package com.aibill.android.service

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import androidx.glance.appwidget.updateAll
import com.aibill.android.di.ApplicationScope
import com.aibill.android.domain.model.TransactionType
import com.aibill.android.presentation.widget.MonthlySummaryWidget
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.components.SingletonComponent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import timber.log.Timber
import java.time.LocalDate

private val Context.widgetDataStore: DataStore<Preferences>
    by preferencesDataStore(name = "widget_data")

/**
 * Widget 数据更新器
 * 通过 DataStore 缓存月度收支数据，供 MonthlySummaryWidget 读取
 *
 * PR 修复：保留 [object] 形态（避免改动 7 处调用方），
 * 内部通过 Hilt [EntryPoint] 拉取进程级 [ApplicationScope]，
 * 替代之前 `notifyTransactionAdded` 每次调用都 `CoroutineScope(IO).launch` 导致的泄漏。
 */
object WidgetDataUpdater {

    @EntryPoint
    @InstallIn(SingletonComponent::class)
    interface WidgetScopeEntryPoint {
        @ApplicationScope
        fun applicationScope(): CoroutineScope
    }

    private fun applicationScope(context: Context): CoroutineScope =
        EntryPointAccessors.fromApplication(
            context.applicationContext,
            WidgetScopeEntryPoint::class.java,
        ).applicationScope()

    object Keys {
        val MONTHLY_EXPENSE = intPreferencesKey("monthly_expense")
        val MONTHLY_INCOME = intPreferencesKey("monthly_income")
        val UPDATED_AT = longPreferencesKey("widget_updated_at")
        /** 缓存对应的月份（YYYY-MM），跨月时需要整体重算 */
        val MONTH_TAG = stringPreferencesKey("widget_month_tag")
    }

    /**
     * 更新月度数据并刷新 Widget
     * 由 HomeViewModel.refresh() 或入账 module（服务端确认之后）调用
     */
    suspend fun updateMonthlySummary(
        context: Context,
        expenseCents: Int,
        incomeCents: Int
    ) {
        try {
            val monthTag = currentMonthTag()
            context.widgetDataStore.edit { prefs ->
                prefs[Keys.MONTHLY_EXPENSE] = expenseCents
                prefs[Keys.MONTHLY_INCOME] = incomeCents
                prefs[Keys.MONTH_TAG] = monthTag
                prefs[Keys.UPDATED_AT] = System.currentTimeMillis()
            }
            // 通知 Widget 刷新
            MonthlySummaryWidget().updateAll(context)
            Timber.d("Widget 数据已更新: month=$monthTag expense=$expenseCents, income=$incomeCents")
        } catch (e: Exception) {
            Timber.e(e, "Widget 数据更新失败")
        }
    }

    /**
     * 当有新交易入库时，原子更新月度缓存并刷新 Widget。
     * 跨月时把缓存重置为本笔（避免把上月数据累加到本月）。
     */
    fun notifyTransactionAdded(
        context: Context,
        type: TransactionType,
        amountCents: Int,
        date: String? = null,
    ) {
        // PR M2：先快照跨月判断所需的月份标签，
        // 避免日期在「早 return 校验」与「实际 IO 写入」之间跨月导致竞态。
        val transactionMonthTag = date?.take(7)
        // 仅累加本月数据；如果传入 date 跨月则跳过（由下次 updateMonthlySummary 刷新）
        if (date != null && transactionMonthTag != currentMonthTag()) return
        // TRANSFER 不计入月度收支，提前 return 避免无谓的 IO + DataStore 写入。
        if (type == TransactionType.TRANSFER) return
        applicationScope(context).launch {
            try {
                val monthTag = currentMonthTag()
                context.widgetDataStore.edit { prefs ->
                    val cachedTag = prefs[Keys.MONTH_TAG]
                    if (cachedTag != monthTag) {
                        // 跨月：重置缓存
                        prefs[Keys.MONTHLY_EXPENSE] = 0
                        prefs[Keys.MONTHLY_INCOME] = 0
                        prefs[Keys.MONTH_TAG] = monthTag
                    }
                    when (type) {
                        TransactionType.EXPENSE -> {
                            prefs[Keys.MONTHLY_EXPENSE] =
                                (prefs[Keys.MONTHLY_EXPENSE] ?: 0) + amountCents
                        }
                        TransactionType.INCOME -> {
                            prefs[Keys.MONTHLY_INCOME] =
                                (prefs[Keys.MONTHLY_INCOME] ?: 0) + amountCents
                        }
                        TransactionType.TRANSFER -> Unit // 已提前 return，这里兜底
                    }
                    prefs[Keys.UPDATED_AT] = System.currentTimeMillis()
                }
                MonthlySummaryWidget().updateAll(context)
            } catch (e: Exception) {
                Timber.e(e, "Widget 刷新通知失败")
            }
        }
    }

    private fun currentMonthTag(): String = LocalDate.now().toString().take(7)

    /**
     * 读取缓存的月度支出（分）；若缓存属于上个月则按 0 返回，避免跨月残留旧月数字。
     */
    suspend fun getMonthlyExpense(context: Context): Int {
        val monthTag = currentMonthTag()
        return context.widgetDataStore.data
            .map { prefs -> if (prefs[Keys.MONTH_TAG] == monthTag) prefs[Keys.MONTHLY_EXPENSE] ?: 0 else 0 }
            .first()
    }

    /**
     * 读取缓存的月度收入（分）；若缓存属于上个月则按 0 返回，避免跨月残留旧月数字。
     */
    suspend fun getMonthlyIncome(context: Context): Int {
        val monthTag = currentMonthTag()
        return context.widgetDataStore.data
            .map { prefs -> if (prefs[Keys.MONTH_TAG] == monthTag) prefs[Keys.MONTHLY_INCOME] ?: 0 else 0 }
            .first()
    }

    /** 退出登录或切号时清空小组件缓存并刷新桌面，避免残留上一账号的收支数字 */
    suspend fun clear(context: Context) {
        try {
            context.widgetDataStore.edit { prefs ->
                prefs[Keys.MONTHLY_EXPENSE] = 0
                prefs[Keys.MONTHLY_INCOME] = 0
                prefs[Keys.MONTH_TAG] = currentMonthTag()
                prefs[Keys.UPDATED_AT] = 0L
            }
            MonthlySummaryWidget().updateAll(context)
        } catch (e: Exception) {
            Timber.e(e, "Widget 清理失败")
        }
    }
}
