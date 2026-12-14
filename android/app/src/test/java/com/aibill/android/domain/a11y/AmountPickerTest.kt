package com.aibill.android.domain.a11y

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** 只测选择机制（距离优先、空候选语义），不涉及任何具体文案词表。 */
class AmountPickerTest {

    @Test
    fun `nearest candidate wins over farther one`() {
        val choice = AmountPicker.pick(
            listOf(
                AmountCandidate("far", "", distance = 3),
                AmountCandidate("near", "", distance = 0),
            ),
            nonPaymentLabels = emptyList(),
        )
        assertEquals("near", choice.value)
    }

    @Test
    fun `empty candidates are not reported as noise`() {
        val choice = AmountPicker.pick(emptyList(), emptyList())
        assertNull(choice.value)
        assertFalse(choice.noiseOnly, "空候选要允许调用方回退全树扫描")
    }

    @Test
    fun `candidates whose context hits an injected label are skipped`() {
        val choice = AmountPicker.pick(
            listOf(
                AmountCandidate("noisy", "LABEL_X", distance = 0),
                AmountCandidate("clean", "", distance = 1),
            ),
            nonPaymentLabels = listOf("LABEL_X"),
        )
        assertEquals("clean", choice.value)
    }

    @Test
    fun `all candidates noisy is reported as noiseOnly`() {
        val choice = AmountPicker.pick(
            listOf(AmountCandidate("noisy", "LABEL_X", distance = 0)),
            nonPaymentLabels = listOf("LABEL_X"),
        )
        assertNull(choice.value)
        assertTrue(choice.noiseOnly)
    }
}
