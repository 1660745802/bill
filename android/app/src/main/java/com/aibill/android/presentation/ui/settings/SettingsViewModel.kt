package com.aibill.android.presentation.ui.settings

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.aibill.android.data.local.datastore.UserPreferences
import com.aibill.android.domain.model.Result
import com.aibill.android.domain.notification.CaptureFunnelStats
import com.aibill.android.domain.notification.PrefilterStats
import com.aibill.android.domain.repository.AuthRepository
import com.aibill.android.data.notification.rules.NotificationRulesManager
import com.aibill.android.service.QuickEntryService
import com.aibill.android.service.UpdateManager
import com.aibill.android.util.AppLogger
import com.aibill.android.util.BatteryOptimizationHelper
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

/**
 * 设置页 ViewModel。
 *
 * 设计要点（**反应式**）：
 * - 所有 [UserPreferences] 派生的偏好字段直接 `stateIn` 为 StateFlow，UI 直接 collect
 * - 不再 init 块里一坨 `first()` 阻塞读取 + `update`
 * - 改偏好只需 set，对应 StateFlow 自动推新值
 *
 * 仅以下"运行时状态"放在 [UiState]：
 * - [notificationListenerGranted] - 系统权限检查（不是偏好）
 * - [isLoading] - 修改密码时的临时状态
 */
@HiltViewModel
class SettingsViewModel @Inject constructor(
    private val authRepository: AuthRepository,
    private val userPreferences: UserPreferences,
    private val appLogger: AppLogger,
    private val notificationRulesManager: NotificationRulesManager,
    private val updateManager: UpdateManager,
    private val prefilterStats: PrefilterStats,
    private val captureFunnelStats: CaptureFunnelStats,
) : ViewModel() {

    data class UiState(
        val notificationListenerGranted: Boolean = false,
        /** 系统通知权限（Android 13+ POST_NOTIFICATIONS / 全局通知开关）；false 时提醒条才出现。 */
        val notificationsEnabled: Boolean = true,
        val isLoading: Boolean = false,
        /** 「拉取记账规则」进行中，用于副标题 + 行内 spinner + 防重复点击。 */
        val isSyncingRules: Boolean = false,
    )

    private val _uiState = MutableStateFlow(UiState())
    val uiState: StateFlow<UiState> = _uiState.asStateFlow()

    // ============ 反应式：直接来自 UserPreferences ============

    val displayName: StateFlow<String> = userPreferences.nickname
        .combine(userPreferences.username) { nickname, username ->
            nickname?.takeIf { it.isNotBlank() }
                ?: username?.takeIf { it.isNotBlank() }
                ?: "用户"
        }
        .stateIn(viewModelScope, SharingStarted.Eagerly, "用户")

    val username: StateFlow<String> = userPreferences.username
        .map { it.orEmpty() }
        .stateIn(viewModelScope, SharingStarted.Eagerly, "")

    val themeMode: StateFlow<String> = userPreferences.themeMode
        .stateIn(viewModelScope, SharingStarted.Eagerly, "system")

    val serverUrl: StateFlow<String> = userPreferences.serverUrl
        .map { it.orEmpty() }
        .stateIn(viewModelScope, SharingStarted.Eagerly, "")

    val hideFromRecents: StateFlow<Boolean> = userPreferences.hideFromRecents
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

    val notificationPrivacy: StateFlow<Boolean> = userPreferences.notificationPrivacy
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

    val appLockEnabled: StateFlow<Boolean> = userPreferences.appLockEnabled
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

    val quickEntryEnabled: StateFlow<Boolean> = userPreferences.quickEntryEnabled
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

    /**
     * 通知 AI 解析总闸（隐私选项，默认开启）。
     *
     * 关闭后 [com.aibill.android.service.NotificationProcessor] 对**每一条**通知直接返回，
     * 即不再自动记账（AI 是通知解析的必要环节），同时通知原文不再送往服务端 AI。
     * 文案必须如实说明这个后果，不能写成「关闭 AI 优化」。
     */
    val aiParseEnabled: StateFlow<Boolean> = userPreferences.aiParseEnabled
        .stateIn(viewModelScope, SharingStarted.Eagerly, true)

    /**
     * Material You 动态取色（Android 12+ 跟随壁纸）。
     *
     * 默认关闭：记账 App 的 primary（品牌青绿）与「支出红 / 收入绿」是一整套语义契约，
     * 跟随壁纸取色会破坏这组配色关系。用户可在 设置 → 外观 手动打开。
     */
    val dynamicColorEnabled: StateFlow<Boolean> = userPreferences.dynamicColorEnabled
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

    /** 开关动态取色。只影响主题渲染，不改任何数据。 */
    fun onDynamicColorChanged(enabled: Boolean) {
        viewModelScope.launch { userPreferences.setDynamicColorEnabled(enabled) }
    }

    // ============ 事件通道（toast / snackbar） ============

    private val _events = Channel<String>(Channel.BUFFERED)
    val events = _events.receiveAsFlow()

    // ============ 操作方法（无需手动 update 偏好字段） ============

    fun onThemeChanged(mode: String) {
        viewModelScope.launch { userPreferences.setThemeMode(mode) }
    }

    fun onHideFromRecentsChanged(enabled: Boolean) {
        viewModelScope.launch { userPreferences.setHideFromRecents(enabled) }
    }

    fun checkNotificationListenerPermission(context: Context) {
        val enabledListeners = android.provider.Settings.Secure.getString(
            context.contentResolver, "enabled_notification_listeners"
        ).orEmpty()
        _uiState.update {
            it.copy(
                notificationListenerGranted = enabledListeners.contains(context.packageName),
                // 用户可能在系统设置里单独关掉本 App 的通知：每次回到设置页重查
                notificationsEnabled = BatteryOptimizationHelper.isPostNotificationEnabled(context),
            )
        }
    }

    fun onNotificationPrivacyChanged(enabled: Boolean) {
        viewModelScope.launch { userPreferences.setNotificationPrivacy(enabled) }
    }

    fun onAppLockChanged(enabled: Boolean) {
        viewModelScope.launch { userPreferences.setAppLockEnabled(enabled) }
    }

    fun onQuickEntryChanged(enabled: Boolean, context: Context) {
        viewModelScope.launch {
            userPreferences.setQuickEntryEnabled(enabled)
            if (enabled) QuickEntryService.start(context) else QuickEntryService.stop(context)
        }
    }

    /**
     * 切换通知 AI 解析总闸。关闭 = 停止通知自动记账，且通知原文不再送服务端解析。
     */
    fun onAiParseChanged(enabled: Boolean) {
        viewModelScope.launch { userPreferences.setAiParseEnabled(enabled) }
    }

    fun onChangePassword(oldPassword: String, newPassword: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true) }
            val result = authRepository.changePassword(oldPassword, newPassword)
            _uiState.update { it.copy(isLoading = false) }
            when (result) {
                is Result.Success -> _events.send("密码修改成功")
                is Result.Error -> _events.send(result.message)
                else -> {}
            }
        }
    }

    fun onExportLogs(@Suppress("UNUSED_PARAMETER") context: Context) {
        viewModelScope.launch {
            try {
                // 预筛拦截分布随导出一起走：这是「拦了什么、是不是误杀」唯一的现场证据
                // 捕获层漏斗紧跟其后（两段相邻），回答「连预筛都没到的那一段丢在哪」
                val logText = appLogger.exportAsText() +
                    "\n" + PrefilterStats.render(prefilterStats.snapshot()) +
                    "\n" + CaptureFunnelStats.render(captureFunnelStats.snapshot())
                val logFile = java.io.File(context.cacheDir, "aibill_log_${System.currentTimeMillis()}.txt")
                logFile.writeText(logText)
                val uri = androidx.core.content.FileProvider.getUriForFile(
                    context, "${context.packageName}.fileprovider", logFile
                )
                val intent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(android.content.Intent.EXTRA_STREAM, uri)
                    addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                context.startActivity(android.content.Intent.createChooser(intent, "分享日志文件"))
            } catch (e: Exception) {
                _events.send("日志导出失败: ${e.message}")
            }
        }
    }

    /**
     * 手动拉取云控规则。
     *
     * 反馈必须区分三态：更新成功 / 本来就是最新 / 拉取失败。
     * 以前 `fetchRules()` 内部吞异常返回 Unit，这里的 `try/catch` 是死代码，
     * 断网也会弹「规则拉取成功」——用户据此以为规则已是新版。
     *
     * 文案不使用「同步」字眼：本工程不存在待上传队列，规则只是一次拉取。
     */
    fun syncRules() {
        if (_uiState.value.isSyncingRules) return
        viewModelScope.launch {
            _uiState.update { it.copy(isSyncingRules = true) }
            try {
                when (val result = notificationRulesManager.fetchRules()) {
                    is NotificationRulesManager.RulesFetchResult.Updated ->
                        _events.send("规则已更新到 v${result.version}")
                    NotificationRulesManager.RulesFetchResult.NotModified ->
                        _events.send("规则已是最新，无需更新")
                    is NotificationRulesManager.RulesFetchResult.Failed ->
                        _events.send("规则拉取失败：${result.message}")
                }
            } finally {
                _uiState.update { it.copy(isSyncingRules = false) }
            }
        }
    }

    /**
     * PR：手动检查更新。先查询 GitHub Release → 比对版本 →
     * 有新版本返回 [UpdateCheckResult.Available]（待用户在 UI 确认后下载）→
     * 已是最新返回 [UpdateCheckResult.UpToDate] → 网络失败返回 [UpdateCheckResult.Failed]。
     *
     * 之前直接 downloadAndInstall() 是不合理的——用户没看到任何确认就被下载了。
     */
    sealed class UpdateCheckResult {
        data class Available(val info: UpdateManager.UpdateInfo) : UpdateCheckResult()
        data object UpToDate : UpdateCheckResult()
        data class Failed(val message: String) : UpdateCheckResult()
    }

    fun checkUpdate(onResult: (UpdateCheckResult) -> Unit) {
        viewModelScope.launch {
            _events.send("正在获取最新版本…")
            val current = com.aibill.android.BuildConfig.VERSION_NAME
            when (val result = updateManager.fetchLatestResult()) {
                is UpdateManager.FetchLatestResult.Success -> {
                    val latest = result.info
                    if (!UpdateManager.isNewerVersion(latest.versionName, current)) {
                        _events.send("已是最新版本 v$current")
                        onResult(UpdateCheckResult.UpToDate)
                    } else {
                        _events.send("发现新版本 ${latest.versionName}")
                        onResult(UpdateCheckResult.Available(latest))
                    }
                }
                UpdateManager.FetchLatestResult.NoUpdate -> {
                    // billserver 权威判定：已是最新（不 fallback GitHub）
                    _events.send("已是最新版本 v$current（服务器无更新）")
                    onResult(UpdateCheckResult.UpToDate)
                }
                is UpdateManager.FetchLatestResult.Failure -> {
                    // 关键修复：之前此分支不发 _events，用户只看到"正在获取…"后永久沉默
                    _events.send(result.message)
                    onResult(UpdateCheckResult.Failed(result.message))
                }
            }
        }
    }

    /**
     * 用户在「发现新版本」对话框点"立即更新"后调用。
     */
    fun startUpdateDownload(context: Context, info: UpdateManager.UpdateInfo) {
        viewModelScope.launch {
            _events.send("开始下载 ${info.versionName}")
            updateManager.downloadAndInstall(context, info)
        }
    }
}
