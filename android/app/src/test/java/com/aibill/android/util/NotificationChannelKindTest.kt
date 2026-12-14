package com.aibill.android.util

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * 通知渠道选择（纯逻辑，无 Android 框架）。
 *
 * 锁三件事：
 * 1. **三类通知不能共用渠道**：共用就无法单独静音回执而不静音待确认；
 * 2. **重要性分配**：待确认/服务异常 = HIGH（要人处理），回执 = LOW（只告知）；
 * 3. **id 唯一且带 `_v2`**：Android 8+ 渠道创建后重要性不可修改，
 *    升级必须换新 id，否则老用户升级后设置不生效。
 */
class NotificationChannelKindTest {

    @Test
    fun `待确认与服务异常是高优先级，回执是低优先级`() {
        assertEquals(
            NotificationChannelKind.Level.HIGH,
            NotificationChannelKind.PENDING_CONFIRM.level,
        )
        assertEquals(
            NotificationChannelKind.Level.HIGH,
            NotificationChannelKind.SERVICE_ALERT.level,
        )
        assertEquals(
            NotificationChannelKind.Level.LOW,
            NotificationChannelKind.AUTO_RECORD_RECEIPT.level,
        )
    }

    @Test
    fun `三个渠道的 id 互不相同`() {
        val ids = NotificationChannelKind.entries.map { it.id }
        assertEquals(ids.size, ids.toSet().size, "渠道 id 重复会导致后建的覆盖前一个：$ids")
    }

    @Test
    fun `渠道 id 全部带 _v2 后缀（避开旧渠道的不可变重要性）`() {
        NotificationChannelKind.entries.forEach { kind ->
            assertTrue(kind.id.endsWith("_v2"), "${kind.name} 的 id 必须以 _v2 结尾：${kind.id}")
        }
    }

    @Test
    fun `渠道 id 使用 aibill 前缀，不污染别的应用的命名空间`() {
        NotificationChannelKind.entries.forEach { kind ->
            assertTrue(kind.id.startsWith("aibill_"), kind.id)
        }
    }

    @Test
    fun `每个渠道都有非空标题与描述（设置页要能看出这是哪类通知）`() {
        NotificationChannelKind.entries.forEach { kind ->
            assertTrue(kind.title.isNotBlank(), kind.name)
            assertTrue(kind.description.isNotBlank(), kind.name)
        }
    }

    @Test
    fun `回执不是高优先级——静音回执靠的是渠道而非调用方自觉`() {
        assertFalse(NotificationChannelKind.AUTO_RECORD_RECEIPT.level == NotificationChannelKind.Level.HIGH)
    }
}
