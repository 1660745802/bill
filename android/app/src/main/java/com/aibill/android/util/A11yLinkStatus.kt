package com.aibill.android.util

import android.content.Context
import com.aibill.android.service.PaymentAccessibilityService

/**
 * 无障碍服务的**连接态**（三态）。
 *
 * 动机：国内 ROM 常在后台断开无障碍连接，但系统设置里的开关**仍然是开的**。
 * 旧实现只看开关（`BatteryOptimizationHelper.isA11yServiceEnabled`），于是首页显示「正常」，
 * 而实际上一条都没在识别 —— 用户以为在记账。这是最需要被发现、却最难发现的失效路径。
 *
 * 判定优先级：
 * 1. 开关关 → [OFF]；
 * 2. 进程内静态 [PaymentAccessibilityService.isServiceConnected] → [CONNECTED]；
 * 3. 否则看心跳：最近 [FRESH_WINDOW_MS] 内服务处理过事件 → [CONNECTED]
 *    （进程重启后静态标志为 false，但服务其实还活着，避免误报）；
 * 4. 以上都不成立 → [DISCONNECTED]（开关开着但服务没连上）。
 */
enum class A11yLinkState {
    /** 系统设置里无障碍开关是关的。 */
    OFF,

    /** 开关开着，但服务已断（ROM 解绑 / 进程被杀 / 初始化失败）。 */
    DISCONNECTED,

    /** 服务可用。 */
    CONNECTED,
}

/**
 * 心跳：无障碍服务每次处理事件时写一次时间戳（节流 60s，避免高频事件写盘）。
 *
 * 跨进程重启后仍然有效（持久化在 SharedPreferences），是「静态标志丢了但服务还活着」
 * 这一窗口期的唯一证据。
 */
object A11yHeartbeat {

    private const val PREFS = "a11y_link"
    private const val KEY_LAST_EVENT_AT = "last_event_at"

    /** 心跳超过这个时长就认为服务已经不在了（只在没有静态连接标志时才用到）。 */
    const val FRESH_WINDOW_MS = 30 * 60 * 1000L

    /** 写盘节流：事件量很大（线上 300 万次/季度），不能每条都落盘。 */
    private const val THROTTLE_MS = 60 * 1000L

    @Volatile
    private var lastWriteAt: Long = 0

    /** 服务处理事件时调用。同一分钟内只写一次。 */
    fun touch(context: Context, now: Long = System.currentTimeMillis()) {
        if (now - lastWriteAt < THROTTLE_MS) return
        lastWriteAt = now
        runCatching {
            context.applicationContext
                .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putLong(KEY_LAST_EVENT_AT, now)
                .apply()
        }
    }

    /** 最近一次事件时间；0 = 从未记录。 */
    fun lastEventAt(context: Context): Long = runCatching {
        context.applicationContext
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getLong(KEY_LAST_EVENT_AT, 0)
    }.getOrDefault(0)

    /** 心跳是否仍然新鲜（服务在 [FRESH_WINDOW_MS] 内处理过事件）。 */
    fun isFresh(context: Context, now: Long = System.currentTimeMillis()): Boolean {
        val last = lastEventAt(context)
        return last > 0 && now - last < FRESH_WINDOW_MS
    }
}

/** 组合开关状态、静态连接标志与心跳，得到三态。纯读、无副作用。 */
object A11yLinkStatus {

    fun of(context: Context, now: Long = System.currentTimeMillis()): A11yLinkState {
        val toggleOn = BatteryOptimizationHelper.isA11yServiceEnabled(context)
        if (!toggleOn) return A11yLinkState.OFF
        if (PaymentAccessibilityService.isServiceConnected) return A11yLinkState.CONNECTED
        return if (A11yHeartbeat.isFresh(context, now)) A11yLinkState.CONNECTED else A11yLinkState.DISCONNECTED
    }

    /** 是否「开关开着但服务已断」——唯一需要主动提醒用户的那个状态。 */
    fun isDisconnected(context: Context): Boolean = of(context) == A11yLinkState.DISCONNECTED
}
