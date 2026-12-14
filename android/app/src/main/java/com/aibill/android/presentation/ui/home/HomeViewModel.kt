package com.aibill.android.presentation.ui.home

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.aibill.android.data.local.datastore.UserPreferences
import com.aibill.android.data.notification.AutomationHealthSource
import com.aibill.android.domain.model.Result
import com.aibill.android.domain.model.Transaction
import com.aibill.android.domain.notification.AutomationHealth
import com.aibill.android.domain.notification.ReviewQueue
import com.aibill.android.domain.repository.AccountRepository
import com.aibill.android.domain.repository.CategoryRepository
import com.aibill.android.domain.repository.StatsRepository
import com.aibill.android.domain.repository.TransactionQuery
import com.aibill.android.domain.repository.TransactionRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import timber.log.Timber
import java.time.LocalDate
import javax.inject.Inject

/**
 * 首页 ViewModel。
 *
 * 设计要点：
 * - 不持有 Application/Context。Widget 更新走 [com.aibill.android.service.WidgetDataUpdater] 静态入口
 *   时，依赖通过 Hilt 注入到上层协程作用域（避免 Application 注入）
 * - 不直接注入 DAO。所有数据访问走 Repository 接口
 * - 删除 [loadWeeklyTrend]：MiniTrendChart 组件已删除
 */
@HiltViewModel
class HomeViewModel @Inject constructor(
    private val transactionRepository: TransactionRepository,
    private val categoryRepository: CategoryRepository,
    private val accountRepository: AccountRepository,
    private val statsRepository: StatsRepository,
    private val reviewQueue: ReviewQueue,
    private val widgetSyncScheduler: com.aibill.android.service.WidgetSyncScheduler,
    private val automationHealthSource: AutomationHealthSource,
    private val userPreferences: UserPreferences,
) : ViewModel() {

    data class HomeUiState(
        val isLoading: Boolean = false,
        val isRefreshing: Boolean = false,
        val monthlyExpense: Int = 0,
        val monthlyIncome: Int = 0,
        val todayTransactions: List<Transaction> = emptyList(),
        val pendingNotificationCount: Int = 0,
        /** 系统前置条件（P0-3）：null = 尚未读取（首帧不闪提示）。 */
        val automationHealth: AutomationHealth? = null,
    )

    sealed class UiEvent {
        data class ShowError(val message: String) : UiEvent()

        /**
         * 该请求 Android 13+ 的通知权限了（设备上只发一次，见 [maybeRequestNotificationPermission]）。
         *
         * 请求本身要 Activity，ViewModel 不持有 Context（类 KDoc 约定），所以做成事件，
         * 由 HomeScreen 用 rememberLauncherForActivityResult 发起。
         */
        data object RequestNotificationPermission : UiEvent()
    }

    private val _uiState = MutableStateFlow(HomeUiState())
    val uiState: StateFlow<HomeUiState> = _uiState.asStateFlow()

    // 一次性事件用 Channel + receiveAsFlow（架构约定）：
    // MutableSharedFlow(replay=0) 在没有订阅者时 emit 直接丢失 —— init 里的
    // refresh() 报错发生在 UI 订阅之前，用户永远看不到那条错误。
    private val _uiEvent = Channel<UiEvent>(Channel.BUFFERED)
    val uiEvent = _uiEvent.receiveAsFlow()

    private val today: String
        get() = LocalDate.now().toString()

    init {
        refresh()
        observePendingNotifications()
        maybeRequestNotificationPermission()
    }

    /**
     * 首次进首页（= 登录成功后的第一屏）请求一次 POST_NOTIFICATIONS。
     *
     * - 先落「已问过」标记再发事件：标记与请求之间不再有可插入的第二次路径
     *   （进程内 init 只跑一次，跨进程靠 DataStore）；
     * - 用户拒绝后不重复骚扰：已问过就不再发事件，想去系统设置开有设置页入口；
     * - 已经授权的情况由 HomeScreen 自己判断跳过，不白弹一次系统对话框。
     */
    private fun maybeRequestNotificationPermission() {
        viewModelScope.launch {
            val asked = runCatching { userPreferences.notificationPermissionAsked.first() }
                .getOrDefault(true)
            if (asked) return@launch
            userPreferences.setNotificationPermissionAsked()
            _uiEvent.send(UiEvent.RequestNotificationPermission)
        }
    }

    private fun observePendingNotifications() {
        viewModelScope.launch {
            reviewQueue.observePendingCount().collect { count ->
                _uiState.update { it.copy(pendingNotificationCount = count) }
            }
        }
    }

    /**
     * 下拉刷新：分类/账户/今日流水/月度合计 4 个并行任务
     */
    fun refresh() {
        refreshAutomationHealth()
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true) }
            try {
                val deferred1 = async { categoryRepository.syncCategories() }
                val deferred2 = async { accountRepository.syncAccounts() }
                val deferred3 = async { loadMonthlyExpense() }
                val deferred4 = async {
                    val success = loadTodayTransactions()
                    if (!success) {
                        _uiEvent.send(UiEvent.ShowError("加载今日流水失败，请检查网络"))
                    }
                }
                awaitAll(deferred1, deferred2, deferred3, deferred4)
            } finally {
                _uiState.update { it.copy(isRefreshing = false) }
            }
        }
    }

    /**
     * 重新读一次系统前置条件（[refresh] 每次调用都会跑，返回首页时即刷新）。
     * 纯静态查询，无 IO；不碰判定链。
     */
    fun refreshAutomationHealth() {
        _uiState.update { it.copy(automationHealth = automationHealthSource.snapshot()) }
    }

    private suspend fun loadTodayTransactions(): Boolean {
        _uiState.update { it.copy(isLoading = true) }
        return when (val result = transactionRepository.getTransactions(
            TransactionQuery(
                page = 1,
                pageSize = 50,
                startDate = today,
                endDate = today,
            ),
        )) {
            is Result.Success -> {
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        todayTransactions = result.data.items.distinctBy { t -> t.clientId },
                    )
                }
                true
            }
            is Result.Error -> {
                _uiState.update { it.copy(isLoading = false) }
                Timber.e("加载今日流水失败: ${result.message}")
                false
            }
            is Result.Loading -> true
        }
    }

    /**
     * 月度统计 + Widget 更新。Widget 更新通过 Repository 接口代理，避免 ViewModel 持 Context。
     */
    private suspend fun loadMonthlyExpense() {
        val now = LocalDate.now()
        when (val result = statsRepository.getSummary(now.year, now.monthValue)) {
            is Result.Success -> {
                _uiState.update {
                    it.copy(monthlyExpense = result.data.expense, monthlyIncome = result.data.income)
                }
                // Widget 更新：通过注入的 Scheduler（不持 Context）
                widgetSyncScheduler.scheduleMonthlyUpdate(
                    expenseCents = result.data.expense,
                    incomeCents = result.data.income,
                )
            }
            is Result.Error -> {
                Timber.e("加载月度支出失败: ${result.message}")
                _uiEvent.send(UiEvent.ShowError("加载月度数据失败: ${result.message}"))
            }
            is Result.Loading -> Unit
        }
    }

}
