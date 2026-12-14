package com.aibill.android.domain.notification

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * 按包自适应准入：静音必须有证据（20 次 0 命中），且必须能被本地强信号救回来。
 *
 * 只测机制（样本门槛 / 命中解除 / 自愈 / 窗口 / 渠道），不依赖任何真实包名或通知文案。
 */
class AdaptivePackageAdmissionTest {

    private val t0 = 1_760_000_000_000L
    private val day = 24L * 60 * 60 * 1000

    private fun capture(
        pkg: String,
        text: String = "plain",
        channel: SourceChannel = SourceChannel.NLS,
        at: Long = t0,
    ) = Capture(
        channel = channel,
        packageName = pkg,
        title = "通知",
        fullText = text,
        receivedAt = at,
    )

    @Test
    fun `noisy package stays allowed until it reaches the sample threshold`() {
        val admission = AdaptivePackageAdmission(InMemoryStore()) { false }
        repeat(AdaptivePackageAdmission.MIN_ATTEMPTS - 1) {
            admission.record(capture("pkg.a", at = t0 + it * day), producedBill = false)
        }
        assertTrue(admission.evaluate(capture("pkg.a", at = t0 + day)) is AdaptivePackageAdmission.Decision.Allow)
    }

    @Test
    fun `package with 20 attempts and zero hits is skipped`() {
        val admission = AdaptivePackageAdmission(InMemoryStore()) { false }
        repeat(AdaptivePackageAdmission.MIN_ATTEMPTS) {
            admission.record(capture("pkg.a", at = t0 + it * day), producedBill = false)
        }
        val decision = admission.evaluate(capture("pkg.a", at = t0 + day))
        assertTrue(decision is AdaptivePackageAdmission.Decision.Skip)
        assertEquals(AdaptivePackageAdmission.MIN_ATTEMPTS, (decision as AdaptivePackageAdmission.Decision.Skip).stats.attempts)
    }

    @Test
    fun `one hit keeps the package alive`() {
        val admission = AdaptivePackageAdmission(InMemoryStore()) { false }
        repeat(AdaptivePackageAdmission.MIN_ATTEMPTS) {
            admission.record(capture("pkg.b", at = t0 + it * day), producedBill = false)
        }
        admission.record(capture("pkg.b", at = t0 + 30 * day), producedBill = true)
        assertTrue(
            admission.evaluate(capture("pkg.b", at = t0 + 30 * day)) is
                AdaptivePackageAdmission.Decision.Allow
        )
    }

    @Test
    fun `muted package is rescued by the injected strong-signal check`() {
        val admission = AdaptivePackageAdmission(InMemoryStore()) { it == RESCUE_MARK }
        repeat(AdaptivePackageAdmission.MIN_ATTEMPTS) {
            admission.record(capture("pkg.c", at = t0 + it * day), producedBill = false)
        }
        val flagged = capture("pkg.c", text = RESCUE_MARK, at = t0 + day)
        assertTrue(admission.evaluate(flagged) is AdaptivePackageAdmission.Decision.Allow)
        assertTrue(admission.evaluate(capture("pkg.c", at = t0 + day)) is AdaptivePackageAdmission.Decision.Skip)
    }

    @Test
    fun `muting expires after the window so a package can come back`() {
        val store = InMemoryStore()
        val admission = AdaptivePackageAdmission(store) { false }
        repeat(AdaptivePackageAdmission.MIN_ATTEMPTS) {
            admission.record(capture("pkg.d", at = t0 + it * day), producedBill = false)
        }
        assertEquals(AdaptivePackageAdmission.Decision.Skip::class, admission.evaluate(capture("pkg.d", at = t0 + day))::class)
        val later = t0 + AdaptivePackageAdmission.WINDOW_MS + day
        assertTrue(admission.evaluate(capture("pkg.d", at = later)) is AdaptivePackageAdmission.Decision.Allow)
    }

    @Test
    fun `a11y channel is never muted`() {
        val admission = AdaptivePackageAdmission(InMemoryStore()) { false }
        repeat(AdaptivePackageAdmission.MIN_ATTEMPTS) {
            admission.record(
                capture("pkg.e", channel = SourceChannel.A11Y, at = t0 + it * day),
                producedBill = false,
            )
        }
        assertTrue(
            admission.evaluate(capture("pkg.e", channel = SourceChannel.A11Y, at = t0 + day)) is
                AdaptivePackageAdmission.Decision.Allow
        )
    }

    private companion object {
        const val RESCUE_MARK = "rescue"
    }

    private class InMemoryStore : PackageAdmissionStore {
        private val map = mutableMapOf<String, AdmissionStats>()

        override fun load(packageName: String): AdmissionStats? = map[packageName]

        override fun save(packageName: String, stats: AdmissionStats) {
            map[packageName] = stats
        }
    }
}
