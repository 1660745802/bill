package com.aibill.android.util

/**
 * 通知渠道注册表：**渠道 id 常量只在这里定义一次**。
 *
 * ## 为什么要三个渠道
 *
 * 渠道是用户能单独控制「哪类通知可以响、可以震、可以弹」的唯一粒度。以前所有通知共用一个
 * `IMPORTANCE_HIGH` + 震动的渠道，导致「已自动记录」的结果回执和「待确认」「服务异常」
 * 一样打断用户——回执只是结果告知，不需要人动作。
 *
 * | 渠道 | 用途 | 重要性 | 响铃/震动 |
 * |---|---|---|---|
 * | [PENDING_CONFIRM] | 待确认（可能被自动入账拦下，需要用户确认/忽略） | HIGH | 是 |
 * | [AUTO_RECORD_RECEIPT] | 已自动入账回执（结果告知，不需要动作） | LOW | 否 |
 * | [SERVICE_ALERT] | 服务异常（NLS/A11Y 监听断开，必须修复） | HIGH | 是 |
 *
 * ## 为什么 id 带 `_v2`
 *
 * Android 8+ **渠道创建后重要性不可修改**（`createNotificationChannel` 对已存在的渠道
 * 只更新名称/描述）。改旧渠道的重要性对老用户无效，用户升级后看到的仍是旧行为。
 * 因此拆分渠道只能**新建 id**；旧渠道 `aibill_auto_record` 不再被任何通知使用，
 * 也不主动删除——用户可能已在那里自定义过开关。
 *
 * 本枚举刻意不引用 `NotificationManager.IMPORTANCE_*`：保持纯 Kotlin，
 * 让渠道选择（哪个渠道、什么重要性）可以脱离 Android 框架做单元测试；
 * 到常量的映射只在 [NotificationHelper] 里做一次。
 */
enum class NotificationChannelKind(
    val id: String,
    val title: String,
    val description: String,
    val level: Level,
) {
    /** 待确认：需要用户动作，允许响铃 + 震动 + Heads-up。 */
    PENDING_CONFIRM(
        id = "aibill_pending_confirm_v2",
        title = "待确认的记账",
        description = "检测到支付通知后提醒你确认入账",
        level = Level.HIGH,
    ),

    /** 已自动入账回执：只告知结果，不打断（无声、无震动、无 Heads-up）。 */
    AUTO_RECORD_RECEIPT(
        id = "aibill_receipt_v2",
        title = "自动入账回执",
        description = "已自动记入一笔流水的回执",
        level = Level.LOW,
    ),

    /** 服务异常：通知监听 / 无障碍服务被系统关掉，不修就会静默漏账。 */
    SERVICE_ALERT(
        id = "aibill_service_alert_v2",
        title = "自动记账服务异常",
        description = "通知监听被系统关闭时提醒你修复",
        level = Level.HIGH,
    ),
    ;

    /** 渠道重要性档位。数值映射见 [NotificationHelper.createNotificationChannels]。 */
    enum class Level {
        /** 响铃 + 震动 + Heads-up（需要人处理） */
        HIGH,

        /** 无声、无震动，只躺在通知栏（结果告知） */
        LOW,
    }
}
