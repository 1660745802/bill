package com.aibill.android.util

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.aibill.android.R
import com.aibill.android.service.UpdateInstallReceiver
import com.aibill.android.service.UpdateManager

/**
 * APK 更新提示通知（温和：发现新版本 → 用户主动点"立即更新"或"稍后"）。
 *
 * PR：定时检查与手动检查统一走此通知器。
 * - 用户点"立即更新" → UpdateInstallReceiver 触发下载
 * - 用户点"稍后"或左滑通知 → 通知消失，下次定时检查再提醒
 */
object UpdateNotifier {
    private const val CHANNEL_ID = "aibill_update"
    private const val CHANNEL_NAME = "应用更新"
    // 与 QuickEntryService(70001) 分开，避免更新提醒覆盖常驻快捷记账通知
    private const val NOTIFICATION_ID = 70002

    fun showUpdateNotification(context: Context, info: UpdateManager.UpdateInfo) {
        ensureChannel(context)

        // 「立即更新」按钮 → 触发下载广播
        // P0-2：把 forceUpdate 传给 receiver，让安装流程拿到正确标记
        val downloadIntent = Intent(context, UpdateInstallReceiver::class.java).apply {
            action = UpdateInstallReceiver.ACTION_DOWNLOAD
            putExtra(UpdateInstallReceiver.EXTRA_VERSION, info.versionName)
            putExtra(UpdateInstallReceiver.EXTRA_URL, info.apkUrl)
            putExtra(UpdateInstallReceiver.EXTRA_SIZE, info.apkSize)
            putExtra(UpdateInstallReceiver.EXTRA_CHANGELOG, info.changelog)
            putExtra(UpdateInstallReceiver.EXTRA_FORCE_UPDATE, info.forceUpdate)
        }
        val downloadPending = PendingIntent.getBroadcast(
            context, 0, downloadIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        // 通知主体点击 → 与「立即更新」按钮同样的下载行为。
        //
        // 2026-10-01：之前整个 Builder 没有 setContentIntent()，点通知主体
        // 是标准 no-op——不打开 Activity、不触发广播。forceUpdate=true 时更是
        // setOngoing(true) + 隐藏「稍后」+ 无 contentIntent → 点不动也划不掉，
        // 通知永远挂在通知栏。
        // 用独立的 requestCode（而非复用 downloadPending）避免系统把主体点击
        // 与 action 按钮当作同一个点击目标。
        val contentPending = PendingIntent.getBroadcast(
            context, 2, downloadIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        // 「稍后」按钮 → 关闭通知（无副作用），让用户主动去 Settings 触发
        // P0-2：forceUpdate=true 时隐藏「稍后」，强制用户升级
        val dismissIntent = Intent(context, UpdateInstallReceiver::class.java).apply {
            action = UpdateInstallReceiver.ACTION_DISMISS
        }
        val dismissPending = PendingIntent.getBroadcast(
            context, 1, dismissIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        // P0-2：forceUpdate=true 时通知不能被普通滑动关闭，要用
        // Ongoing 标记 + 强制升级文案 + 隐藏「稍后」
        val changelogText = info.changelog.ifBlank { "点击立即更新升级到 ${info.versionName}" }
        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(if (info.forceUpdate) "必须升级到 ${info.versionName}" else "发现新版本 ${info.versionName}")
            .setContentText(changelogText.lines().first())
            .setStyle(NotificationCompat.BigTextStyle().bigText(changelogText))
            .setPriority(if (info.forceUpdate) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setContentIntent(contentPending)
            .addAction(0, "立即更新", downloadPending)

        if (!info.forceUpdate) {
            // 可选升级：可关闭、可点「稍后」
            builder
                .setAutoCancel(true)
                .addAction(0, "稍后", dismissPending)
        } else {
            // 强制升级：用户不能取消通知，必须点「立即更新」走下载流程
            builder.setOngoing(true)
        }

        val notification = builder.build()

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, notification)
    }

    fun cancel(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(NOTIFICATION_ID)
    }

    private fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT,
            ).apply { description = "有新版本时提示更新（不会自动下载）" }
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
        }
    }
}
