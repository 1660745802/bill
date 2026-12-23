package com.aibill.android.service

import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import timber.log.Timber
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * APK 下载完成广播接收器。
 *
 * 安全模型：
 * - AndroidManifest 中 `android:permission="android.permission.ACCESS_DOWNLOAD_MANAGER"`
 *   要求发送方必须持有系统级 signature 权限，只有 DownloadManager 服务能发出。
 * - BroadcastReceiver.getCallingPackage() 是 hidden API（编译不可用），这里不靠它；
 *   改为只认 [pendingDownloads] 里登记过的 downloadId，并向 DownloadManager 反查
 *   下载状态，只对 `STATUS_SUCCESSFUL` 的下载触发安装。
 */
class DownloadCompleteReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) return

        val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
        if (id == -1L) return
        // 只处理本进程主动 enqueue 的下载：伪造的 downloadId 在这里就被丢掉
        val entry = pendingDownloads.remove(id) ?: return

        if (!isDownloadSuccessful(context, id)) {
            Timber.w("DownloadCompleteReceiver: 下载未成功，跳过安装 id=$id")
            return
        }

        val apkFile = File(context.getExternalFilesDir(UpdateManager.APK_SUBDIR), entry.fileName)
        if (apkFile.exists()) {
            UpdateManager.installApk(context, apkFile, entry.expectedSha256)
        } else {
            Timber.w("DownloadCompleteReceiver: APK 文件不存在 path=${apkFile.absolutePath}")
        }
    }

    /** 向 DownloadManager 反查该 id 是否 `STATUS_SUCCESSFUL`；查询失败一律保守跳过。 */
    private fun isDownloadSuccessful(context: Context, id: Long): Boolean {
        return try {
            val dm = context.applicationContext
                .getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            dm.query(DownloadManager.Query().setFilterById(id)).use { cursor ->
                if (!cursor.moveToFirst()) return false
                val statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS)
                statusIdx >= 0 && cursor.getInt(statusIdx) == DownloadManager.STATUS_SUCCESSFUL
            }
        } catch (e: Exception) {
            Timber.w(e, "DownloadCompleteReceiver: 查询下载状态失败 id=$id")
            false
        }
    }

    companion object {
        /** downloadId → (文件名, 注册时间, 期望 SHA-256)，用于超时清理避免 map 永久增长 */
        data class PendingEntry(
            val fileName: String,
            val registeredAt: Long,
            val expectedSha256: String? = null,
        )

        /**
         * P2-2：全局 ConcurrentHashMap 而非 Hilt @Singleton。
         * 理由：
         * 1. DownloadCompleteReceiver 是 BroadcastReceiver，不能 @Inject
         * 2. 仅下载场景使用，同时只有一个 APK 下载（多版本同下场景罕见）
         * 3. cleanupExpired() 在每次新下载入队时触发，避免 map 无限增长
         * 4. 进程重启后 map 清空是 acceptable——用户需重新点击「立即更新」
         *    （DownloadManager 本身也是进程内服务，重启会丢下载状态）
         */
        val pendingDownloads = ConcurrentHashMap<Long, PendingEntry>()

        /** 24 小时过期阈值 */
        private const val ENTRY_TTL_MS = 24L * 60 * 60 * 1000

        /**
         * 清理超过 24h 的过期条目（仅在新的下载入队时触发，避免额外定时任务）。
         * DownloadManager.remove() 不发 COMPLETE 广播，map 中条目会残留，
         * 这里通过 lazy 清理确保内存可控。
         */
        @Synchronized
        fun cleanupExpired() {
            val now = System.currentTimeMillis()
            val expired = pendingDownloads.entries.filter { now - it.value.registeredAt > ENTRY_TTL_MS }
            expired.forEach { pendingDownloads.remove(it.key) }
            if (expired.isNotEmpty()) {
                Timber.d("DownloadCompleteReceiver: 清理过期条目 count=${expired.size}")
            }
        }
    }
}
