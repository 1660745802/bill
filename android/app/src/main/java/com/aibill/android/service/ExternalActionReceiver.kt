package com.aibill.android.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.aibill.android.presentation.MainActivity
import timber.log.Timber

/**
 * 外部 Intent 接收器（Tasker / 快捷指令 / 第三方 App 对接）。
 *
 * 仅处理「打开 App 记账页」（非静默入账），任意调用方可用。
 * 静默入账能力已隔离到 [ExternalAutoRecordReceiver]，由 AndroidManifest 的
 * `android:permission="${applicationId}.permission.QUICK_RECORD"` 在 AMS 派发层强制鉴权。
 */
class ExternalActionReceiver : BroadcastReceiver() {

    companion object {
        const val ACTION_QUICK_RECORD = "com.aibill.ACTION_QUICK_RECORD"
        const val EXTRA_AMOUNT = "amount"
        const val EXTRA_TYPE = "type"
        const val EXTRA_DESCRIPTION = "description"
        const val EXTRA_AUTO_CONFIRM = "auto_confirm"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != ACTION_QUICK_RECORD) return

        if (intent.getBooleanExtra(EXTRA_AUTO_CONFIRM, false)) {
            Timber.w(
                "ExternalActionReceiver: 忽略开放接收器上的 auto_confirm=true，请改用 " +
                    ExternalAutoRecordReceiver.ACTION_QUICK_RECORD_AUTO
            )
            return
        }

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("navigate_to", "manual_record")
        }
        context.startActivity(launchIntent)
    }
}
