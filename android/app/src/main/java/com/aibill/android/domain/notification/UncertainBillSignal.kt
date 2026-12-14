package com.aibill.android.domain.notification

/**
 * 「AI 判非账，但本地证据足够强」的**复核信号**。
 *
 * 用途只有一个：把**静默丢弃**换成**让用户看一眼**（进待审池）。它不判定「这是账」，
 * 也不自动入账 —— 「是不是账」仍然归 AI，最终决定权归用户。
 *
 * 动机（线上 `ai_parse_logs` 实证）：
 * - `交易提醒 你有一笔18.90元的支出，点击领2元电费` 被判 non-bill，
 * - 而 `交易提醒 你有一笔59.00元的支出，` 能成功。
 * 差别只是**促销尾巴**。静默丢掉这类 = 真漏账，且用户永远不知道。
 *
 * 反例同样来自线上：`滴滴数科：入账¥96,800.00预估额度` —— 有金额也有「入账」，
 * 但它是营销额度，不是账。所以 [Vocabulary.noise] 里必须挡住「额度/预估/日报/余额」这类语义，
 * 否则待审池会被广告淹没（比分包准入失效更糟）。
 *
 * 纯字符串判定、无 Android 依赖，可单测（`UncertainBillSignalTest`）。
 */
object UncertainBillSignal {

    /**
     * @param amountCents 本地解析出的金额（分），已过 [MIN_CENTS]..[MAX_CENTS]
     * @param type        `expense` / `income` / `transfer`（只用于待审项的类型预填）
     */
    data class Signal(val amountCents: Int, val type: String)

    /** 金额：`¥15.00` / `￥15` / `15.00元`（含千分位）。 */
    private val AMOUNT = Regex("""[¥￥][ \t]*\d[\d,]*(?:\.\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?[ \t]*元""")

    /**
     * 判定用词表（云控 `processor.uncertain_*`，缺失时用 `assets/default_rules.json` 兜底）。
     *
     * 词表属于「文案会变」的数据，不写在代码里。**全空 = 没有任何词能命中动词 → 永远 null**，
     * 即退回「AI 判非账就丢弃」的原行为，不会误把东西塞进待审池。
     *
     * @param noise        出现即认为「不是一笔待用户确认的交易」：营销、汇总、凭证、账户状态
     * @param transferVerbs 转账类（优先级最高：还款/转账常同时含「到账」字样）
     */
    data class Vocabulary(
        val noise: List<String> = emptyList(),
        val transferVerbs: List<String> = emptyList(),
        val incomeVerbs: List<String> = emptyList(),
        val expenseVerbs: List<String> = emptyList(),
    )

    /** 少于 1 分或多于 10 万元的金额不当成待确认交易（与 a11y 的金额区间同一口径）。 */
    const val MIN_CENTS = 1
    const val MAX_CENTS = 10_000_000

    /** 文本过短/过长都不可信（过长多为整页文本或复制的营销长文）。 */
    private const val MIN_TEXT_LEN = 4
    private const val MAX_TEXT_LEN = 200

    /** 识别强交易特征；null = 证据不足（保持今天的「丢弃」行为）。 */
    fun detect(text: String, vocab: Vocabulary): Signal? {
        val value = text.trim()
        if (value.length < MIN_TEXT_LEN || value.length > MAX_TEXT_LEN) return null
        if (vocab.noise.any { it.isNotEmpty() && value.contains(it) }) return null
        val cents = firstAmountCents(value) ?: return null
        val type = typeOf(value, vocab) ?: return null
        return Signal(cents, type)
    }

    /** 取第一个可解析金额（分）。 */
    fun firstAmountCents(text: String): Int? =
        AMOUNT.findAll(text).firstNotNullOfOrNull { match ->
            parseCents(match.value)?.takeIf { it in MIN_CENTS..MAX_CENTS }
        }

    /** `¥1,234.56` / `1,234.56元` → 123456。 */
    fun parseCents(raw: String): Int? {
        val digits = raw.filter { it.isDigit() || it == '.' }
        val decimal = digits.toBigDecimalOrNull() ?: return null
        return runCatching {
            decimal.movePointRight(2)
                .setScale(0, java.math.RoundingMode.HALF_UP)
                .intValueExact()
        }.getOrNull()
    }

    /** 动词 → 类型。转账类优先级最高（还款/转账常同时含「到账」字样）。 */
    private fun typeOf(text: String, vocab: Vocabulary): String? = when {
        vocab.transferVerbs.any { it.isNotEmpty() && text.contains(it) } -> "transfer"
        vocab.incomeVerbs.any { it.isNotEmpty() && text.contains(it) } -> "income"
        vocab.expenseVerbs.any { it.isNotEmpty() && text.contains(it) } -> "expense"
        else -> null
    }
}
