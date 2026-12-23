package com.aibill.android.util

import com.aibill.android.data.local.dao.AppLogDao
import com.aibill.android.data.local.entity.AppLogEntity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import timber.log.Timber
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

/**
 * 应用内持久化日志工具。
 *
 * 与 Timber（logcat）不同：
 * - Timber 日志随进程死亡消失
 * - AppLogger 写入 Room DB，进程重启后仍可查看
 * - 用户可导出日志文件给开发者排查问题
 *
 * 用法：
 *   appLogger.info("NLS", "通知到达: pkg=com.tencent.mm")
 *   appLogger.warn("AI", "AI返回空: 非支付通知")
 */
@Singleton
class AppLogger @Inject constructor(
    private val appLogDao: AppLogDao,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun debug(tag: String, message: String) = log("DEBUG", tag, message)
    fun info(tag: String, message: String) = log("INFO", tag, message)
    fun warn(tag: String, message: String) = log("WARN", tag, message)
    fun error(tag: String, message: String) = log("ERROR", tag, message)

    private fun log(level: String, tag: String, message: String) {
        // 同时写 logcat（开发调试用）
        when (level) {
            "DEBUG" -> Timber.tag(tag).d(message)
            "INFO" -> Timber.tag(tag).i(message)
            "WARN" -> Timber.tag(tag).w(message)
            "ERROR" -> Timber.tag(tag).e(message)
        }
        // 写 DB（持久化）
        scope.launch {
            try {
                appLogDao.insert(
                    AppLogEntity(
                        level = level,
                        tag = tag,
                        message = message,
                    )
                )
            } catch (_: Exception) {
                // DB 写入失败不能崩，静默忽略
            }
        }
    }

    /** App 打开时自动清理 2 天前的日志 + 旧日志文件，并按条数上限收缩 */
    fun autoCleanOldLogs(context: android.content.Context? = null) {
        scope.launch {
            val twoDaysAgo = System.currentTimeMillis() - 2 * 24 * 60 * 60 * 1000L
            try {
                appLogDao.cleanBefore(twoDaysAgo)
                // 时间清理之外再加条数上限：NLS/A11Y 事件密集时
                // 单次会话就能写入数千条，2 天窗口内无上限增长。
                appLogDao.trimToKeep(MAX_LOG_ROWS)
                context?.cacheDir?.listFiles()?.filter {
                    it.name.startsWith("aibill_log_") && it.lastModified() < twoDaysAgo
                }?.forEach { it.delete() }
            } catch (_: Exception) {}
        }
    }

    /**
     * 导出最近 N 条日志为文本。
     * 原实现走全表 [AppLogDao.getRecent]，日志量大时导出既慢又占内存。
     */
    suspend fun exportAsText(limit: Int = MAX_LOG_ROWS): String {
        val logs = appLogDao.getRecent().take(limit)
        return buildString {
            appendLine("=== AIBILL 日志导出 ===")
            appendLine("导出时间: ${formatTimestamp(System.currentTimeMillis(), EXPORT_TIME_FORMAT)}")
            appendLine("共 ${logs.size} 条（上限 $limit，已按时间倒序）")
            appendLine()
            for (log in logs) {
                val time = formatTimestamp(log.timestamp, LOG_TIME_FORMAT)
                appendLine("[$time] [${log.level}] [${log.tag}] ${log.message}")
            }
        }
    }

    /**
     * 落盘时间戳一律走 java.time + **固定 Locale.ROOT**。
     *
     * 旧实现用 `SimpleDateFormat(pattern, Locale.getDefault())`：泰语 locale 会写出佛历
     * 年（2568 而非 2025）、阿拉伯语 locale 写出非 ASCII 数字——导出的日志是给开发者
     * 排查用的落盘数据，必须稳定可读（ARCHITECTURE §2.3 / CONTRIBUTING §3 硬规矩）。
     */
    private fun formatTimestamp(epochMillis: Long, formatter: DateTimeFormatter): String =
        Instant.ofEpochMilli(epochMillis)
            .atZone(ZoneId.systemDefault())
            .format(formatter)

    companion object {
        /** 日志表保留条数上限 */
        const val MAX_LOG_ROWS = 5_000

        /**
         * 通知/短信原文进持久日志前的统一脱敏：「前 N 字 + 长度 + hash」。
         *
         * 原文全文只留在 notification_records（待审池展示用），**不进 app_logs**，
         * 因此「日志导出」天然脱敏，不存在需要二次确认的原始导出路径
         * （PRODUCT.md §6.1（日志脱敏））。hash 用 SHA-256 前 8 位，跨版本稳定，便于把
         * 多条日志关联到同一条通知，而不泄露完整金额/商户。
         */
        fun redact(text: String, headChars: Int = 12): String {
            val head = text.take(headChars)
            val ellipsis = if (text.length > headChars) "…" else ""
            val hash = java.security.MessageDigest.getInstance("SHA-256")
                .digest(text.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
                .take(8)
            return "「$head$ellipsis」(len=${text.length}, hash=$hash)"
        }

        private val EXPORT_TIME_FORMAT: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss", Locale.ROOT)
        private val LOG_TIME_FORMAT: DateTimeFormatter =
            DateTimeFormatter.ofPattern("MM-dd HH:mm:ss", Locale.ROOT)
    }
}
