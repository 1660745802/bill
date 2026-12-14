package com.aibill.android.util

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import com.aibill.android.R
import com.aibill.android.presentation.MainActivity
import com.aibill.android.service.AutoRecordActionReceiver
import com.aibill.android.service.NotificationActionReceiver

/**
 * 通知弹窗辅助工具
 * 用于展示自动记账确认通知（Heads-up 样式）
 * 支持通知隐私模式（金额显示为 ¥***）
 *
 * 渠道 id / 重要性统一在 [NotificationChannelKind] 定义；本类只负责创建渠道与选渠道。
 */
object NotificationHelper {

    private const val A11Y_DISCONNECTED_NOTIFICATION_ID = -2

    /**
     * 「NLS 已断开」提醒的固定通知 id。
     * ⚠️ 与两个 ActionReceiver 里 `getIntExtra(EXTRA_NOTIFICATION_ID, -1)` 的
     * 「无效 id」哨兵同值，是个隐患（见 PRODUCT §六.2 #13）；当前两套 id
     * 实际不相交（那边只有 recordId 截断值），先不动语义。
     */
    private const val NLS_DISCONNECTED_NOTIFICATION_ID = -1

    /**
     * 创建三个通知渠道（Android O+）。
     *
     * 重复调用安全（`createNotificationChannel` 幂等）。**重要性只在首次创建时生效**：
     * 已存在的渠道只更新名称/描述，所以调高/调低重要性必须换新 id（见 [NotificationChannelKind]）。
     */
    fun createNotificationChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return

        val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val audioAttributes = AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .build()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        NotificationChannelKind.entries.forEach { kind ->
            val high = kind.level == NotificationChannelKind.Level.HIGH
            val channel = NotificationChannel(
                kind.id,
                kind.title,
                if (high) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = kind.description
                setShowBadge(true)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                if (high) {
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 200, 100, 200)
                    setSound(soundUri, audioAttributes)
                } else {
                    // 回执是结果告知：无声、无震动，不打断当前操作
                    enableVibration(false)
                    setSound(null, null)
                }
            }
            manager.createNotificationChannel(channel)
        }
    }

    /**
     * 格式化金额显示
     * @param amountCent 金额（分）
     * @param privacyMode 是否隐私模式
     */
    fun formatAmount(amountCent: Int, privacyMode: Boolean): String {
        return if (privacyMode) {
            "¥***"
        } else {
            "¥${"%.2f".format(amountCent / 100.0)}"
        }
    }

    /**
     * 展示确认通知（Heads-up 弹窗）
     *
     * @param context       上下文
     * @param recordId      NotificationRecordEntity 的 id
     * @param amount        金额，单位：分
     * @param description   消费描述
     * @param source        来源名称（如"微信支付"、"支付宝"）
     * @param privacyMode   是否开启隐私模式
     */
    fun showConfirmNotification(
        context: Context,
        recordId: Long,
        amount: Int,
        description: String?,
        source: String,
        privacyMode: Boolean = false,
        type: String = "expense",
    ) {
        createNotificationChannels(context)

        val notificationId = recordId.toInt()
        val amountDisplay = formatAmount(amount, privacyMode)
        val descDisplay = if (privacyMode) "***" else description
        // PR #38：隐私模式下 source 也隐藏，避免锁屏泄露消费场景
        val sourceDisplay = if (privacyMode) "***" else source

        // 确认 Action
        val confirmIntent = Intent(context, NotificationActionReceiver::class.java).apply {
            action = NotificationActionReceiver.ACTION_CONFIRM
            putExtra(NotificationActionReceiver.EXTRA_RECORD_ID, recordId)
            putExtra(NotificationActionReceiver.EXTRA_NOTIFICATION_ID, notificationId)
        }
        val confirmPending = PendingIntent.getBroadcast(
            context,
            recordId.toInt(),
            confirmIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        // 忽略 Action
        val ignoreIntent = Intent(context, NotificationActionReceiver::class.java).apply {
            action = NotificationActionReceiver.ACTION_IGNORE
            putExtra(NotificationActionReceiver.EXTRA_RECORD_ID, recordId)
            putExtra(NotificationActionReceiver.EXTRA_NOTIFICATION_ID, notificationId)
        }
        val ignorePending = PendingIntent.getBroadcast(
            context,
            recordId.toInt() + 10000,
            ignoreIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        // 点击通知正文 → 打开 App 通知中心页
        val contentIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("navigate_to", "notification_center")
        }
        val contentPending = PendingIntent.getActivity(
            context,
            recordId.toInt() + 20000,
            contentIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val contentText = buildString {
            append(sourceDisplay)
            append(" · ")
            append(amountDisplay)
            if (!descDisplay.isNullOrBlank()) {
                append("\n")
                append(descDisplay)
            }
        }

        val notification = NotificationCompat.Builder(context, NotificationChannelKind.PENDING_CONFIRM.id)
            .setSmallIcon(R.drawable.ic_notification)
            // PR #38：隐私模式标题完全泛化，不区分支出/收入、不暴露来源
            .setContentTitle(
                when {
                    privacyMode -> "检测到一笔新交易"
                    type == "income" -> "💰 检测到一笔收入"
                    else -> "💰 检测到一笔支出"
                }
            )
            .setContentText(contentText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(contentText))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_RECOMMENDATION)
            .setDefaults(NotificationCompat.DEFAULT_VIBRATE or NotificationCompat.DEFAULT_SOUND)
            .setAutoCancel(true)
            .setContentIntent(contentPending)
            .addAction(0, "✓ 确认记账", confirmPending)
            .addAction(buildReplyAction(context, recordId, notificationId))
            .addAction(0, "忽略", ignorePending)
            .setVisibility(
                if (privacyMode) NotificationCompat.VISIBILITY_SECRET
                else NotificationCompat.VISIBILITY_PUBLIC
            )
            .build()

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE)
            as NotificationManager
        manager.notify(notificationId, notification)

        // Heads-up 弹窗由系统自动在几秒后收起到通知栏，无需手动 cancel。
        // 之前的 scheduleAutoCancel 会在 10s 后把通知栏里的也删掉，
        // 导致用户来不及操作就丢失通知。现在保留通知直到用户主动处理。
    }

    private val pendingCancels = java.util.concurrent.ConcurrentHashMap<Int, Runnable>()
    private val cancelHandler = Handler(Looper.getMainLooper())

    /** RemoteInput key，NotificationActionReceiver 中读取回复文本用 */
    const val REMOTE_INPUT_KEY = "remote_input_note"

    /**
     * 构建"备注"回复 Action：用户可在通知栏直接输入备注后确认记账。
     */
    private fun buildReplyAction(context: Context, recordId: Long, notificationId: Int): NotificationCompat.Action {
        val remoteInput = androidx.core.app.RemoteInput.Builder(REMOTE_INPUT_KEY)
            .setLabel("输入备注后确认")
            .build()

        val replyIntent = Intent(context, NotificationActionReceiver::class.java).apply {
            action = NotificationActionReceiver.ACTION_CONFIRM_WITH_NOTE
            putExtra(NotificationActionReceiver.EXTRA_RECORD_ID, recordId)
            putExtra(NotificationActionReceiver.EXTRA_NOTIFICATION_ID, notificationId)
        }
        val replyPending = PendingIntent.getBroadcast(
            context,
            recordId.toInt() + 30000,
            replyIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE // MUTABLE required for RemoteInput
        )

        return NotificationCompat.Action.Builder(0, "✏️ 备注", replyPending)
            .addRemoteInput(remoteInput)
            .build()
    }

    private fun scheduleAutoCancel(
        manager: NotificationManager,
        notificationId: Int,
        delayMs: Long,
    ) {
        // 如果该 notificationId 已有旧 Runnable（同 id 通知被覆盖），先移除旧的
        pendingCancels.remove(notificationId)?.let { cancelHandler.removeCallbacks(it) }

        val runnable = Runnable {
            try {
                manager.cancel(notificationId)
            } finally {
                pendingCancels.remove(notificationId)
            }
        }
        pendingCancels[notificationId] = runnable
        cancelHandler.postDelayed(runnable, delayMs)
    }

    /**
     * 取消指定 notificationId 的自动收起 Runnable。
     * 当用户手动确认/忽略通知时调用，避免 Runnable 残留。
     */
    fun cancelPendingAutoCancel(notificationId: Int) {
        pendingCancels.remove(notificationId)?.let { cancelHandler.removeCallbacks(it) }
    }

    /**
     * 显示 NLS 断连提醒通知
     * 当心跳检测发现通知监听服务被系统杀死时调用
     */
    fun showNlsDisconnectedNotification(context: Context) {
        createNotificationChannels(context)

        val intent = Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
        val pendingIntent = PendingIntent.getActivity(
            context, 30000, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(context, NotificationChannelKind.SERVICE_ALERT.id)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("⚠️ 自动记账已断开")
            .setContentText("通知监听服务被系统关闭，点击前往设置重新开启")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NLS_DISCONNECTED_NOTIFICATION_ID, notification)
    }

    /**
     * 撤销「NLS 已断开」提醒。
     * 监听服务恢复连接后调用（PRODUCT §五.4：不主张不确定的状态——
     * 服务已恢复，残留的「已断开」通知就是在断言一个假状态）。
     */
    fun cancelNlsDisconnectedNotification(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(NLS_DISCONNECTED_NOTIFICATION_ID)
    }

    /**
     * 显示无障碍服务断连提醒通知。
     *
     * @param connected true = 设置开关仍开着、但服务已被系统断开（需到设置里
     *   重新关闭再开启）；false = 开关已被关闭。两者处置动作相同但文案不同——
     *   开关已开的情况下说「重新开启」，用户会以为不用做任何事。
     */
    fun showA11yDisconnectedNotification(context: Context, connected: Boolean = false) {
        createNotificationChannels(context)

        val intent = Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)
        val pendingIntent = PendingIntent.getActivity(
            context, 30001, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(context, NotificationChannelKind.SERVICE_ALERT.id)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("⚠️ 无障碍记账已断开")
            .setContentText(
                if (connected) "开关仍开着，但服务已被系统断开，需到设置里重新关闭再开启"
                else "支付页面自动识别已停止，点击前往设置重新开启"
            )
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(A11Y_DISCONNECTED_NOTIFICATION_ID, notification)
    }

    /**
     * 撤销「无障碍已断开」提醒。
     * 服务恢复连接后调用，避免残留的「已断开」通知继续误导用户去设置里重连。
     */
    fun cancelA11yDisconnectedNotification(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(A11Y_DISCONNECTED_NOTIFICATION_ID)
    }

    /**
     * 自动记账成功后的 Heads-up 通知，带「撤销」「查看」Action Button。
     *
     * - 标题："已记账 · {来源}"
     * - 内容："¥{金额} · {分类} · {描述}"
     * - **隐私模式**：金额与描述/来源隐去，但**分类名保留**——隐私模式要防的是
     *   锁屏被看到“花了多少、买了什么”，不是“这类花销记成了什么”；分类不可隐藏，
     *   否则用户无法从通知判断这笔是否记对
     * - **不自动消失**（c85d48d 决策：自动消失会在用户看到前蒸发，
     *   一律保留至用户划掉或点击处理）
     * - 点击通知本体 = 查看流水
     *
     * @param clientId     交易的 clientId，用于撤销时定位记录
     * @param categoryName 已入账的分类名（可能为 null：AI 未给分类、或轻量回执无上下文）
     * @param autoDismissMs 非 null **且无 Action** 时，指定毫秒数后自动收起
     *   （轻反馈场景用）；带 Action 的通知始终保留，撤销窗口不缩水
     */
    fun showAutoRecordedNotification(
        context: Context,
        recordId: Long,
        amount: Int,
        description: String?,
        categoryName: String? = null,
        source: String,
        privacyMode: Boolean = false,
        autoDismissMs: Long? = null,
        clientId: String? = null,
    ) {
        createNotificationChannels(context)

        val notificationId = recordId.toInt()
        val amountDisplay = formatAmount(amount, privacyMode)
        val sourceDisplay = if (privacyMode) "***" else source
        val categoryDisplay = categoryName?.takeIf { it.isNotBlank() }

        // 判断是否为带 Action 的完整通知（有 clientId）还是轻反馈通知
        val hasActions = clientId != null

        // 标题 & 内容
        val title = if (hasActions) {
            if (privacyMode) "已记账" else "已记账 · $sourceDisplay"
        } else {
            "已自动记录"
        }
        val contentText = buildList {
            // 隐私模式：金额、描述、来源全部不出现；只留分类
            if (!privacyMode) add(amountDisplay)
            categoryDisplay?.let { add(it) }
            if (!privacyMode) add(description ?: sourceDisplay)
        }.joinToString(" · ").ifBlank { "有一笔新记录" }

        // 点击通知 → 打开流水页
        val viewIntent = Intent(context, MainActivity::class.java).apply {
            action = "VIEW_TRANSACTIONS"
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val viewPending = PendingIntent.getActivity(
            context,
            if (clientId != null) clientId.hashCode() else (recordId.toInt() + 50000),
            viewIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(context, NotificationChannelKind.AUTO_RECORD_RECEIPT.id)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(contentText)
            .setAutoCancel(true)
            .setContentIntent(viewPending)
            .setVisibility(
                if (privacyMode) NotificationCompat.VISIBILITY_SECRET
                else NotificationCompat.VISIBILITY_PUBLIC
            )

        if (hasActions) {
            // 回执走上 `AUTO_RECORD_RECEIPT` 渠道（IMPORTANCE_LOW）：不响铃、不震动、不 Heads-up。
            // 这里的 setPriority 只对 API < 26 有意义（minSdk=26，实际不生效），保留是为了语义完整。
            builder.setPriority(NotificationCompat.PRIORITY_DEFAULT)

            // 撤销 Action
            val undoIntent = Intent(context, AutoRecordActionReceiver::class.java).apply {
                action = AutoRecordActionReceiver.ACTION_UNDO
                putExtra(AutoRecordActionReceiver.EXTRA_CLIENT_ID, clientId)
                putExtra(AutoRecordActionReceiver.EXTRA_NOTIFICATION_ID, notificationId)
            }
            val undoPending = PendingIntent.getBroadcast(
                context,
                clientId!!.hashCode() + 1,
                undoIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(0, "撤销", undoPending)

            // 查看 Action
            val viewActionIntent = Intent(context, MainActivity::class.java).apply {
                action = "VIEW_TRANSACTIONS"
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val viewActionPending = PendingIntent.getActivity(
                context,
                clientId.hashCode() + 2,
                viewActionIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(0, "查看", viewActionPending)
        } else {
            // Lightweight notification (used by NotificationActionReceiver confirmation feedback)
            builder.setPriority(NotificationCompat.PRIORITY_DEFAULT)
        }

        val notification = builder.build()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(notificationId, notification)

        // 如果指定了 autoDismissMs 但没有使用 setTimeoutAfter（无 actions 场景），
        // 用 Handler 方式自动取消
        if (!hasActions && autoDismissMs != null) {
            scheduleAutoCancel(manager, notificationId, autoDismissMs)
        }
    }
}
