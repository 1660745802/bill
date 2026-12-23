package com.aibill.android.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.aibill.android.di.ApplicationScope
import com.aibill.android.domain.record.RecordIntake
import com.aibill.android.domain.record.RecordIntent
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import timber.log.Timber
import javax.inject.Inject

/**
 * 同签名静默入账接收器。
 *
 * 安全模型：在 AndroidManifest 中声明
 * `android:permission="${applicationId}.permission.QUICK_RECORD"`（signature 级别），
 * 由 AMS 在广播派发时校验发送方身份，彻底替代不可靠的 `Binder.getCallingUid()`。
 */
@AndroidEntryPoint
class ExternalAutoRecordReceiver : BroadcastReceiver() {

    @Inject lateinit var recordIntake: RecordIntake

    @Inject @ApplicationScope lateinit var scope: CoroutineScope

    companion object {
        const val ACTION_QUICK_RECORD_AUTO = "com.aibill.ACTION_QUICK_RECORD_AUTO"
        private const val BROADCAST_FINISH_TIMEOUT_MS = 8_000L
    }

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != ACTION_QUICK_RECORD_AUTO) return

        val amount = intent.getIntExtra(ExternalActionReceiver.EXTRA_AMOUNT, 0)
        val type = intent.getStringExtra(ExternalActionReceiver.EXTRA_TYPE) ?: "expense"
        val description = intent.getStringExtra(ExternalActionReceiver.EXTRA_DESCRIPTION)

        if (amount <= 0) {
            Timber.w("ExternalAutoRecordReceiver: 无效金额 amount=$amount")
            return
        }

        val pendingResult = goAsync()
        scope.launch {
            try {
                // 在广播 ANR 窗口内尽量等完入账；超窗先结束广播，任务继续在 ApplicationScope 跑完
                withTimeoutOrNull(BROADCAST_FINISH_TIMEOUT_MS) {
                    val outcome = recordIntake.intake(
                        RecordIntent.ExternalQuickRecord(
                            amount = amount,
                            type = type,
                            description = description,
                        ),
                    )
                    val failure = outcome.failure
                    if (failure != null) {
                        Timber.w(
                            "ExternalAutoRecordReceiver: 静默入账失败 amount=$amount clientId=%s reason=%s",
                            outcome.clientId,
                            failure.userMessage,
                        )
                    } else {
                        Timber.d(
                            "ExternalAutoRecordReceiver: 静默记录成功 amount=$amount clientId=${outcome.clientId}",
                        )
                    }
                }
            } finally {
                pendingResult.finish()
            }
        }
    }
}
