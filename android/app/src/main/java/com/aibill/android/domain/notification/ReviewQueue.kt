package com.aibill.android.domain.notification

import com.aibill.android.domain.model.NotificationRecord
import kotlinx.coroutines.flow.Flow

/**
 * 待审池 module：通知中心与首页红点读取 `notification_records` 的**唯一**入口。
 *
 * ## 为什么存在（而不是删掉）
 *
 * 收口前这里是 `NotificationRecordRepository`：6 个方法与 `NotificationRecordDao`
 * 一对一转发，interface ≈ implementation——典型的 shallow module。但**不能删**：
 * 删了 DAO 就会漏进 ViewModel，破坏「ViewModel 只经 interface 访问数据」的分层。
 * 于是升级成按**意图**命名的读取口：
 *
 * - 原来 `observePending` / `observeConfirmed` / `observeAllWithConfirmedSince`
 *   三个近似查询收敛成一个 [observe]——通知中心展示的就是「待审 + 最近已确认」；
 * - 方法按意图命名，只保留少量读取口 + 两个状态标记方法。
 *
 * ## 边界
 *
 * - **确认（confirm）不在这里**：它已经归 `RecordIntake`（服务端确认 + 跨表写入），
 *   这里再开一个入口就会出现第二条入账路径。
 * - 写入只保留 [ignore]（纯状态标记，不入账、不发回执）。
 *
 * 返回类型是 domain 的 [NotificationRecord] 而非 Entity——「Entity 不出 data 层」。
 */
interface ReviewQueue {

    /**
     * 观察待审（`parsed` + 历史遗留的 `raw`）+ [sinceMillis] 之后已确认 + 已忽略的记录。
     *
     * `raw` 是 ≤1.6.1 的解析失败原文（现已不再写入，见 [CaptureArchive]）：保留读取是为了
     * 老用户升级后不静默丢历史数据，通知中心仍可确认/忽略。
     * `ignored` 也在窗口内返回，供「已忽略」区展示与恢复（P0-1：忽略可找回）。
     *
     * @param sinceMillis 已确认 / 已忽略记录的展示窗口下界（通知中心传 24h 前的时间戳）
     */
    fun observe(sinceMillis: Long): Flow<List<NotificationRecord>>

    /** 观察待审计数（首页红点 / 通知中心角标）。 */
    fun observePendingCount(): Flow<Int>

    /** 按 id 取一条；确认 / 忽略前核对状态用。 */
    suspend fun findById(id: Long): NotificationRecord?

    /**
     * 把一条记录映射到**流水** id（「已自动记录」行点进去看的交易详情）。
     *
     * `notification_records` 只存审计线索 `linked_client_id`，真正的服务端 `id` 在
     * `pending_transactions`（`client_id → server_transaction_id`）。这里只做一次只读关联，
     * 不把第二个 DAO 泄给上层。
     *
     * @return null = 该行没有 `linked_client_id`（老行）或已无对应缓存（交易被删/已撤销）
     */
    suspend fun findLinkedTransactionId(id: Long): Int?

    /** 忽略一条：只把状态置为 `ignored`，不入账、不发回执。 */
    suspend fun ignore(id: Long)

    /**
     * 恢复一条被忽略的记录（`ignored → parsed`）：**纯状态回滚，无入账副作用**。
     *
     * 这是「忽略可找回」的落点：用户点错一次不应导致静默漏账；是否真入账仍由用户
     * 后续在待审池里确认。恢复目标固定为 `parsed`（即便原行是历史 `raw`，恢复后它仍
     * 是「不可审」的待补条目，只是重新可见）。
     */
    suspend fun restore(id: Long)
}
