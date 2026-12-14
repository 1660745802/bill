package com.aibill.android.data.local.datastore

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.runBlocking
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.inject.Inject
import javax.inject.Singleton

private val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "user_preferences")

/**
 * 用户偏好设置存储（非敏感数据）
 * Token 存储在 EncryptedSharedPreferences 中，不在此处
 */
@Singleton
class UserPreferences @Inject constructor(
    @ApplicationContext private val context: Context
) {
    private val dataStore = context.dataStore

    // 用于在 OkHttp Interceptor 同步路径上读取 serverUrl，避免每个请求都 runBlocking DataStore
    private val serverUrlCache = AtomicReference<String?>(null)

    // 区分「尚未加载」与「已加载但为 null」：只用 AtomicReference<String?> 时，
    // server_url 未配置会每次都落到 runBlocking（缓存里是 null，get()?.let 命不中），
    // 于是在 OkHttp 线程上反复阻塞 DataStore，违背本类「避开同步路径 runBlocking」的初衷。
    private val serverUrlLoaded = AtomicBoolean(false)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    init {
        // 热流订阅：每次 serverUrl 变化同步更新 AtomicReference
        dataStore.data
            .map { it[Keys.SERVER_URL] }
            .distinctUntilChanged()
            .onEach {
                serverUrlCache.set(it)
                serverUrlLoaded.set(true)
            }
            .stateIn(scope, SharingStarted.Eagerly, null)
    }

    // --- Keys ---
    private object Keys {
        val SERVER_URL = stringPreferencesKey("server_url")
        val USER_ID = intPreferencesKey("user_id")
        val USERNAME = stringPreferencesKey("username")
        val NICKNAME = stringPreferencesKey("nickname")
        val THEME_MODE = stringPreferencesKey("theme_mode")
        val HIDE_FROM_RECENTS = booleanPreferencesKey("hide_from_recents")
        val NOTIFICATION_PRIVACY = booleanPreferencesKey("notification_privacy")

        /** 是否已主动请求过 POST_NOTIFICATIONS（设备级；拒绝后不再弹） */
        val NOTIFICATION_PERMISSION_ASKED = booleanPreferencesKey("notification_permission_asked")
        val APP_LOCK_ENABLED = booleanPreferencesKey("app_lock_enabled")
        val QUICK_ENTRY_ENABLED = booleanPreferencesKey("quick_entry_enabled")
        val DYNAMIC_COLOR_ENABLED = booleanPreferencesKey("dynamic_color_enabled")
        val AI_PARSE_ENABLED = booleanPreferencesKey("ai_parse_enabled")
        val CAPTURE_FUNNEL_COUNTS = stringPreferencesKey("capture_funnel_counts")
    }

    // --- Server URL ---
    val serverUrl: Flow<String?> = dataStore.data.map { it[Keys.SERVER_URL] }

    /**
     * 同步读取当前 serverUrl，仅供 OkHttp Interceptor 等必须在主线程/OkHttp 线程
     * 同步获取值的场景使用。值由 init 块中的热流维护。
     *
     * 启动竞态兑底：热流尚未首次发射时缓存为 null，此时同步读一次 DataStore
     * （仅在缓存未就绪时发生，首次调用后由热流接管，不再重复读）。
     */
    fun getServerUrlBlocking(): String? {
        if (serverUrlLoaded.get()) return serverUrlCache.get()
        return runBlocking {
            dataStore.data.map { it[Keys.SERVER_URL] }.first()
                .also {
                    serverUrlCache.set(it)
                    serverUrlLoaded.set(true)
                }
        }
    }

    suspend fun setServerUrl(url: String) {
        dataStore.edit { it[Keys.SERVER_URL] = url }
    }

    // --- User Info ---
    val userId: Flow<Int?> = dataStore.data.map { it[Keys.USER_ID] }
    val username: Flow<String?> = dataStore.data.map { it[Keys.USERNAME] }
    val nickname: Flow<String?> = dataStore.data.map { it[Keys.NICKNAME] }

    suspend fun setUserInfo(id: Int, username: String, nickname: String?) {
        dataStore.edit { prefs ->
            prefs[Keys.USER_ID] = id
            prefs[Keys.USERNAME] = username
            nickname?.let { prefs[Keys.NICKNAME] = it }
        }
    }

    // --- Theme ---
    val themeMode: Flow<String> = dataStore.data.map { it[Keys.THEME_MODE] ?: "system" }

    suspend fun setThemeMode(mode: String) {
        dataStore.edit { it[Keys.THEME_MODE] = mode }
    }

    // --- Dynamic Color（Android 12+ Material You） ---
    /**
     * 用户是否启用 Material You 动态取色（跟随系统壁纸色调）。
     *
     * 默认 **false**：记账 App 的 primary（品牌青绿）与「支出红 / 收入绿」是一整套
     * 配套的语义契约。跟随壁纸取色会让 primary 变成壁纸里的任意颜色，出现
     * 「主按钮和支出金额同色」「选中 chip 和危险操作同色」这类语义冲突。
     * 想尝鲜的用户可在 Settings → 外观 手动打开。
     */
    val dynamicColorEnabled: Flow<Boolean> = dataStore.data.map {
        it[Keys.DYNAMIC_COLOR_ENABLED] ?: false
    }

    suspend fun setDynamicColorEnabled(enabled: Boolean) {
        dataStore.edit { it[Keys.DYNAMIC_COLOR_ENABLED] = enabled }
    }

    // --- Hide from Recents ---
    val hideFromRecents: Flow<Boolean> = dataStore.data.map { it[Keys.HIDE_FROM_RECENTS] ?: false }

    suspend fun setHideFromRecents(enabled: Boolean) {
        dataStore.edit { it[Keys.HIDE_FROM_RECENTS] = enabled }
    }

    // --- Notification Privacy ---
    val notificationPrivacy: Flow<Boolean> = dataStore.data.map { it[Keys.NOTIFICATION_PRIVACY] ?: true }

    suspend fun setNotificationPrivacy(enabled: Boolean) {
        dataStore.edit { it[Keys.NOTIFICATION_PRIVACY] = enabled }
    }

    // --- 通知权限（Android 13+ POST_NOTIFICATIONS） ---
    /**
     * 是否已经主动请求过一次通知权限。**设备级**，与账号无关。
     *
     * 只用于「首次进入首页/登录成功请求一次」：用户拒绝后置 true，不再骚扰；
     * 之后想开只能去系统设置（设置页有入口）。
     */
    val notificationPermissionAsked: Flow<Boolean> =
        dataStore.data.map { it[Keys.NOTIFICATION_PERMISSION_ASKED] ?: false }

    suspend fun setNotificationPermissionAsked() {
        dataStore.edit { it[Keys.NOTIFICATION_PERMISSION_ASKED] = true }
    }

    // --- AI Parse ---
    /** AI 智能解析开关，默认开启。关闭后只走正则不调 AI（高级用户隐私选项） */
    val aiParseEnabled: Flow<Boolean> = dataStore.data.map { it[Keys.AI_PARSE_ENABLED] ?: true }

    suspend fun setAiParseEnabled(enabled: Boolean) {
        dataStore.edit { it[Keys.AI_PARSE_ENABLED] = enabled }
    }

    // --- 捕获层漏斗计数（P0-2：跨进程重启不丢） ---
    /**
     * 未上报的漏斗计数快照（单行 JSON）。**设备级**，不属于用户身份：
     * 登出 / 换号时 [clearUserInfo] 不清它（计数用于「AI 失败率是否可见」，与账号无关）。
     */
    val captureFunnelCounts: Flow<String?> = dataStore.data.map { it[Keys.CAPTURE_FUNNEL_COUNTS] }

    suspend fun setCaptureFunnelCounts(json: String) {
        dataStore.edit { it[Keys.CAPTURE_FUNNEL_COUNTS] = json }
    }

    suspend fun clearCaptureFunnelCounts() {
        dataStore.edit { it.remove(Keys.CAPTURE_FUNNEL_COUNTS) }
    }

    // --- App Lock ---
    val appLockEnabled: Flow<Boolean> = dataStore.data.map { it[Keys.APP_LOCK_ENABLED] ?: false }

    suspend fun setAppLockEnabled(enabled: Boolean) {
        dataStore.edit { it[Keys.APP_LOCK_ENABLED] = enabled }
    }

    // --- Quick Entry ---
    val quickEntryEnabled: Flow<Boolean> = dataStore.data.map { it[Keys.QUICK_ENTRY_ENABLED] ?: false }

    suspend fun setQuickEntryEnabled(enabled: Boolean) {
        dataStore.edit { it[Keys.QUICK_ENTRY_ENABLED] = enabled }
    }

    /**
     * 登出：只清除**用户身份信息**。
     *
     * ⚠️ 不要改成 `dataStore.edit { it.clear() }`：那会把 [Keys.SERVER_URL] 一起抹掉，
     * 导致 `ServerUrlInterceptor` 回落到占位地址 `http://localhost:3000/api/`，
     * **登出后无法再登录**。设备级设置（主题 / 通知隐私 / 应用锁 / AI 开关）也不属于
     * 用户身份，退登后应继续生效。
     */
    suspend fun clearUserInfo() {
        dataStore.edit { prefs ->
            prefs.remove(Keys.USER_ID)
            prefs.remove(Keys.USERNAME)
            prefs.remove(Keys.NICKNAME)
        }
    }
}
