package com.aibill.android.domain.a11y

/**
 * 一个「像金额」的候选，带它与「支付成功」锚点的结构距离。
 *
 * @param distance 0 = 与成功词同一个文本节点；1 = 成功词父节点的子树（含兄弟）；
 *                 ≥2 = 上溯的层数。越小越可能是本次实付金额。
 * @param context  金额左侧 [AmountPicker.CONTEXT_WINDOW] 字（中文 UI 的标签总在金额前：
 *                 「余额 ¥1,234.00」「实付 ¥15.00」），用于识别非本次支付的语义。
 */
data class AmountCandidate(
    val value: String,
    val context: String,
    val distance: Int,
)

/**
 * 从一组候选里挑「本次实付金额」。
 *
 * 动机（线上数据）：支付结果页常同时渲染「余额」「红包」「可借额度」，
 * 而旧实现取**全树第一个**正则命中 —— 错金额会一路进 summary → AI → 账本，
 * 用户不会报错，只会不再信任账本。**宁可漏抓，不可错账**：
 * 候选全部带非实付语义时返回 null（走「无金额」路径：重试一次后丢弃），
 * 而不是硬塞一个错金额。
 *
 * 纯函数、无 Android 依赖，判定口径可单测（`AmountPickerTest`）。
 */
object AmountPicker {

    /** 金额左侧参与语义判断的字符数。 */
    const val CONTEXT_WINDOW = 12

    /** 邻域上溯层数上限。真实结果页「实付」与「支付成功」的距离通常 ≤ 2 层。 */
    const val MAX_NEIGHBOR_LEVEL = 3

    /**
     * @param value    选中的金额文本（正则命中片段），null = 没有可用的实付金额
     * @param noiseOnly true = 有候选但全是非实付语义（区别于「一个候选都没有」，
     *                  后者允许调用方回退到全树扫描）
     */
    data class Choice(val value: String?, val noiseOnly: Boolean)

    /**
     * 按「距离优先、其次扫描顺序」挑第一个非噪音候选；全是噪音则返回 [Choice.noiseOnly]。
     *
     * @param nonPaymentLabels 非本次支付的语义标签（云控 `a11y.non_payment_labels`）。
     *   命中即认为这个金额不是「本次实付」（余额/优惠/额度这类账户状态或营销信息）。
     *   空 = 不做语义过滤，只按距离挑（云控与内置兜底都缺失时的降级）。
     */
    fun pick(candidates: List<AmountCandidate>, nonPaymentLabels: List<String>): Choice {
        if (candidates.isEmpty()) return Choice(null, noiseOnly = false)
        // sortedBy 是稳定排序：同距离的候选保持原扫描顺序（先文档序、再子树序）。
        val ordered = candidates.sortedBy { it.distance }
        val clean = ordered.firstOrNull { !isNoise(it.context, nonPaymentLabels) }
        return if (clean != null) Choice(clean.value, noiseOnly = false) else Choice(null, noiseOnly = true)
    }

    /** 金额左侧上下文是否含非实付语义。 */
    fun isNoise(context: String, nonPaymentLabels: List<String>): Boolean =
        nonPaymentLabels.any { it.isNotEmpty() && context.contains(it) }

    /** 取金额左侧上下文窗口。 */
    fun contextOf(text: String, matchStart: Int): String =
        text.substring(maxOf(0, matchStart - CONTEXT_WINDOW), matchStart)

    /** 把一段文本里所有正则命中转成候选（上下文取自命中处左侧窗口）。 */
    fun collect(text: String, amountRegex: Regex, distance: Int): List<AmountCandidate> =
        amountRegex.findAll(text).map { match ->
            AmountCandidate(
                value = match.value,
                context = contextOf(text, match.range.first),
                distance = distance,
            )
        }.toList()
}
