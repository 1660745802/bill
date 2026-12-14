package com.aibill.android.domain.notification

/**
 * 按包自适应准入：**用历史命中率决定这个包还值不值得交给 AI**。
 *
 * ## 为什么需要
 *
 * 线上 2353 次 AI 调用里约 19% 来自「永远不出账」的包：`com.follow.clash` 322 次
 * 0 条成功、`com.taobao.taobao` 51 次全空、中国移动 App 91% 空、滴滴推送的是
 * 「入账¥96,800 预估额度」这类广告。这些调用既费 AI 额度、费电，又会在用户手机上
 * 频繁亮屏/通知，**却永远不可能产出账目**。
 *
 * 判定链里「这个包是不是在记账」是**统计问题**，不是规则问题：写死包名表会随
 * 用户安装、App 版本更新立刻过期，所以这里用每个包自己的历史命中率自适应。
 *
 * ## 三条安全阀（宁可晚一点静音，也不许静音掉真账）
 *
 * 1. **样本门槛**：至少 [MIN_ATTEMPTS] 次调用 + **0 次成功**才静音。一两笔偶发空结果不算。
 * 2. **窗口重置**：[WINDOW_MS] 后计数归零重算 —— 包升级后行为会变，不能永久拉黑。
 * 3. **本地强信号自愈**：静音期间每次通知仍跑一遍本地 [UncertainBillSignal]（纯正则，
 *    无 AI 成本）。一旦出现「金额 + 支出动词」，**立刻放行**并清零统计 ——
 *    真账不会因为历史上都是广告而永远进不来。
 *
 * 静音只发生在**通知渠道**（[SourceChannel.NLS]/[SourceChannel.SMS]）；无障碍渠道线上
 * 74/74 全成功，没有任何理由省这一次调用。
 */
class AdaptivePackageAdmission(
    private val store: PackageAdmissionStore,
    /** 静音期间的「自愈」判据：返回 true 表示这条文本有强交易信号，必须放行。词表由调用方（云控快照）提供。 */
    private val rescue: (String) -> Boolean,
) {

    /** 统计窗口：30 天。超过就重新开始计数。 */
    private val windowMs: Long = WINDOW_MS

    /** 是否放行这条通知进 AI。纯读 + 本地正则，不做 IO 之外的事。 */
    fun evaluate(capture: Capture): Decision {
        if (capture.channel == SourceChannel.A11Y) return Decision.Allow
        val now = capture.receivedAt
        val stats = freshStats(capture.packageName, now) ?: return Decision.Allow
        if (stats.successes > 0 || stats.attempts < MIN_ATTEMPTS) return Decision.Allow
        // 已达静音条件：只有本地强信号能把它救回来。
        return if (rescue(capture.fullText)) {
            Decision.Allow
        } else {
            Decision.Skip(stats)
        }
    }

    /** 记录一次实际调用结果。[producedBill] = 这次调用是否产出了账/待确认。 */
    fun record(capture: Capture, producedBill: Boolean) {
        if (capture.channel == SourceChannel.A11Y) return
        val now = capture.receivedAt
        val base = freshStats(capture.packageName, now)
            ?: AdmissionStats(attempts = 0, successes = 0, windowStart = now)
        store.save(
            capture.packageName,
            base.copy(
                attempts = base.attempts + 1,
                successes = base.successes + if (producedBill) 1 else 0,
            ),
        )
    }

    private fun freshStats(packageName: String, now: Long): AdmissionStats? {
        val stats = store.load(packageName) ?: return null
        return if (now - stats.windowStart > windowMs) null else stats
    }

    sealed interface Decision {
        data object Allow : Decision

        /** 静音命中；带出统计供日志/排障（不含正文）。 */
        data class Skip(val stats: AdmissionStats) : Decision
    }

    companion object {
        /** 静音门槛：≥20 次调用且 0 次成功。 */
        const val MIN_ATTEMPTS: Int = 20

        /** 统计窗口 30 天（命中「近一个月都在发广告」这个语义）。 */
        const val WINDOW_MS: Long = 30L * 24 * 60 * 60 * 1000
    }
}

/** 每个包的统计。金额/正文一概不存，只存计数。 */
data class AdmissionStats(
    val attempts: Int,
    val successes: Int,
    val windowStart: Long,
)

/** 计数存取（实现见 `data/notification/PrefsPackageAdmissionStore`）。 */
interface PackageAdmissionStore {
    fun load(packageName: String): AdmissionStats?

    fun save(packageName: String, stats: AdmissionStats)
}
