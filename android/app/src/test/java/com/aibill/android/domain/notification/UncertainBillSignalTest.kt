package com.aibill.android.domain.notification

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

/** 只测结构逻辑（金额解析、词表注入语义）；词表内容全是占位符，不绑定真实文案。 */
class UncertainBillSignalTest {

    @Test
    fun `amount parsing handles separators and currency forms`() {
        assertEquals(123456, UncertainBillSignal.parseCents("¥1,234.56"))
        assertEquals(123456, UncertainBillSignal.parseCents("1,234.56元"))
        assertEquals(1500, UncertainBillSignal.parseCents("￥15"))
        assertNull(UncertainBillSignal.parseCents("元"))
    }

    private val vocab = UncertainBillSignal.Vocabulary(
        noise = listOf("NOISE_W"),
        transferVerbs = listOf("TRANS_V"),
        incomeVerbs = listOf("INCOME_V"),
        expenseVerbs = listOf("EXPENSE_V"),
    )

    @Test
    fun `verb in injected vocabulary decides type and transfer wins`() {
        assertEquals("expense", UncertainBillSignal.detect("EXPENSE_V ¥15.00", vocab)?.type)
        assertEquals("income", UncertainBillSignal.detect("INCOME_V ¥15.00", vocab)?.type)
        assertEquals("transfer", UncertainBillSignal.detect("INCOME_V TRANS_V ¥15.00", vocab)?.type)
    }

    @Test
    fun `noise word vetoes even with amount and verb`() {
        assertNull(UncertainBillSignal.detect("EXPENSE_V NOISE_W ¥15.00", vocab))
    }

    @Test
    fun `empty vocabulary never detects`() {
        assertNull(UncertainBillSignal.detect("EXPENSE_V ¥15.00", UncertainBillSignal.Vocabulary()))
    }
}
