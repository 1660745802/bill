<script setup lang="ts">
import { ref, onMounted, computed, watch } from 'vue'
import { Line } from 'vue-chartjs'
import {
  Chart as ChartJS, CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip,
} from 'chart.js'
import api from '@/api/index'
import Money from '@/components/ui/Money.vue'
import { useRouter } from 'vue-router'
import { useClusterStore } from '@/stores/cluster'
import { usePeriodStore } from '@/stores/period'
import { useQuickEntry } from '@/composables/useQuickEntry'
import LedgerLabel from '@/components/ui/LedgerLabel.vue'
import SheetRow from '@/components/ui/SheetRow.vue'
import Notice from '@/components/ui/Notice.vue'
import EmptyState from '@/components/ui/EmptyState.vue'
import { useChartColors, ink } from '@/utils/chart'

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip)

interface TrendItem { date: string; total: number }
interface AlertItem { type: string; message: string }

const loading = ref(true)
const error = ref(false)
const data = ref<any | null>(null)
const dismissed = ref<Set<number>>(new Set())
const router = useRouter()
const cluster = useClusterStore()
const period = usePeriodStore()
const quick = useQuickEntry()
let fetchSeq = 0

onMounted(() => { fetchDashboard(); cluster.loadPortfolio() })
watch(() => period.current, () => {
  dismissed.value = new Set()
  error.value = false
  loading.value = true
  void fetchDashboard()
})
watch(() => quick.state.savedSeq, () => {
  void fetchDashboard()
})

function openRecentTx(tx: any) {
  const m = typeof tx.date === 'string' && /^\d{4}-\d{2}/.test(tx.date) ? tx.date.slice(0, 7) : undefined
  const kw = tx.description || tx.category_name || undefined
  router.push({ path: '/ledger', query: { ...(m ? { m } : {}), ...(kw ? { kw } : {}) } })
}

async function fetchDashboard() {
  const seq = ++fetchSeq
  try {
    const res = await api.get('/stats/dashboard', {
      params: { year: period.year, month: period.month },
    })
    if (seq !== fetchSeq) return
    // code != 0 也必须进 error：否则 data 仍是 null，模板会落到
    // 「这一周还没有支出」等空态，把「没读到」谎报成「你没花钱」。
    if (res.data.code === 0) data.value = res.data.data
    else error.value = true
  } catch {
    if (seq === fetchSeq) error.value = true
  } finally {
    if (seq === fetchSeq) loading.value = false
  }
}

/** 页面级错误态的重试：清错误、回到骨架屏，再拉一次 */
function reload() {
  error.value = false
  loading.value = true
  fetchDashboard()
}

const ASSET_META: Record<string, { label: string; color: string }> = {
  liquid: { label: '活期', color: 'var(--color-action)' },
  savings: { label: '定期', color: 'var(--color-info)' },
  investment: { label: '投资', color: 'var(--color-ink-3)' },
  property: { label: '不动产', color: 'var(--color-warn)' },
  credit: { label: '信用卡', color: 'var(--color-expense)' },
  loan: { label: '贷款', color: 'var(--color-expense)' },
  other: { label: '其他', color: 'var(--color-ink-4)' },
}
const OTHER_ASSET = { label: '其他', color: 'var(--color-ink-4)' }
const assetMeta = (t: string) => ASSET_META[t] ?? OTHER_ASSET

/**
 * 资产构成。
 *
 * 用 cluster store 的 `assetSplit`，而不是在这页自己重算：
 * 分组、占比、空态都由 `lib/portfolio.ts` 算好（**总价值口径**，与顶部仪表同源），
 * 这里只做展示：中文标签 + 颜色 + 按值降序。
 *
 * （`data.asset_breakdown` 这个字段已经删了——它是 `Σ accounts.balance` 的
 * **现金口径**第二套算法。以前这页正是“同屏两套口径给出两个不同构成”的翻版。）
 *
 * store 里已经是服务端口径的纯投影（分组、占比、空态都在
 * `lib/portfolio.ts` 算好），这里只做展示：中文标签 + 颜色 + 按值降序。
 */
const assetRows = computed(() =>
  cluster.assetSplit
    .map((r) => ({
      type: r.key,
      label: assetMeta(r.key).label,
      color: assetMeta(r.key).color,
      total: r.value,
      percent: Math.round(r.percent),
    }))
    .sort((a, b) => b.total - a.total),
)

/**
 * 负债：只读 portfolio 的 `liability`（负余额账户合计 + 账户数）。
 *
 * 以前这里还有第二套定义（按 `asset_breakdown` 挑 total<0 或类型是 credit/loan），
 * 会把一张**正余额**的信用卡当成负债行显示成正的「负债」数。
 * portfolio 未加载时返回空 —— 不拿另一个口径的数字先顶上。
 *
 * `type: 'liability'` 是固定哨兵，**不走 `assetMeta`**（那里没有这一项，会退成
 * 「其他」）；标签与颜色直接给：负债用支出色，与金额的 `tone="expense"` 一致。
 */
const liabilityRows = computed(() => {
  const liab = cluster.liability
  if (!liab || liab.accountCount === 0) return []
  return [{
    type: 'liability' as const,
    label: '负债',
    color: 'var(--color-expense)',
    total: liab.total,
    count: liab.accountCount,
  }]
})

/** 已经有账户了吗？决定「没记余额」该提示去记余额还是去添加账户 */
const hasAccounts = computed(() => (cluster.portfolio?.accounts.length ?? 0) > 0)

const { schemeTick } = useChartColors()

const trendChartData = computed(() => {
  void schemeTick.value // 配色方案变化时重绘
  const main = ink.strong
  return {
    labels: (data.value?.trend_7days ?? []).map((d: TrendItem) => d.date.slice(5)),
    datasets: [{
      data: (data.value?.trend_7days ?? []).map((d: TrendItem) => d.total / 100),
      borderColor: main,
      backgroundColor: 'rgba(127,127,127,0.10)',
      fill: true, tension: 0.38, borderWidth: 1.75, pointRadius: 2.5,
      pointBackgroundColor: main, pointBorderWidth: 0,
    }],
  }
})

const trendChartOptions = computed(() => ({
  responsive: true, maintainAspectRatio: false,
  plugins: {
    legend: { display: false },
    tooltip: { displayColors: false, callbacks: { label: (c: any) => `¥${c.parsed.y.toFixed(2)}` } },
  },
  scales: {
    y: { display: false, beginAtZero: true },
    x: {
      grid: { display: false },
      border: { display: false },
      ticks: { font: { size: 10 }, color: ink.mid, maxRotation: 0 },
    },
  },
}))

const hasTrend = computed(() => (data.value?.trend_7days ?? []).some((d: TrendItem) => d.total > 0))

const visibleAlerts = computed(() =>
  (data.value?.alerts ?? []).filter((_: AlertItem, i: number) => !dismissed.value.has(i)),
)

const alertTone = (t: string) =>
  t.includes('exceeded') || t === 'large_expense' ? 'danger'
    : t === 'subscription_due' ? 'info' : 'warn'

/** 「这个月走到哪了」——仪表给钱，这里给时间进度，两件事不重复 */
const monthProgress = computed(() => {
  // 数据没读到时不报「已记 0 笔」——那会把失败说成事实
  if (!data.value) return ''
  const count = data.value.summary?.transaction_count ?? 0
  if (period.isCurrent) {
    return `${period.month} 月已过 ${period.daysElapsed} / ${period.daysInMonth} 天 · 已记 ${count} 笔`
  }
  return `${period.year} 年 ${period.month} 月（共 ${period.daysInMonth} 天）· 已记 ${count} 笔`
})
</script>

<template>
  <div class="space-y-6">
    <!-- 报头：周期与读数都在仪表面上，这里只回答「这个月走到哪了」 -->
    <div class="dash-masthead">
      <div>
        <h1 class="text-lg font-semibold" style="color: var(--color-ink-1)">
          {{ period.isCurrent ? '本月' : `${period.year} 年 ${period.month} 月` }}
        </h1>
        <p class="text-[0.75rem] mt-0.5" style="color: var(--color-ink-3)">{{ monthProgress }}</p>
      </div>
    </div>

    <!-- 加载 -->
    <div v-if="loading" class="space-y-6">
      <div class="skeleton h-24 rounded-lg" />
      <div class="grid lg:grid-cols-2 gap-6">
        <div class="skeleton h-44 rounded-lg" />
        <div class="skeleton h-44 rounded-lg" />
      </div>
    </div>

    <!-- 失败：不能再往下走空态分支（那会谎报「这一周还没有支出」） -->
    <div v-else-if="error" class="space-y-3">
      <Notice tone="danger">本月数据加载失败，请检查网络后重试。</Notice>
      <button type="button" class="btn btn-outline btn-sm" @click="reload">重试</button>
    </div>

    <div v-else-if="data" class="grid lg:grid-cols-[minmax(0,1fr)_21rem] gap-6 items-start">
      <!-- ═══ 主栏 ═══
           净资产 / 本月支出 / 储蓄率 三块读数已由常驻仪表面承担，页面里不重复：
           仪表回答「我现在什么状况」，本页回答「为什么」。
           所以主栏从待办和趋势开始，进来第一眼是事情，不是数字。      -->
      <div class="space-y-6 min-w-0">

        <!-- 待办 -->
        <section v-if="visibleAlerts.length" class="space-y-2">
          <LedgerLabel :count="visibleAlerts.length">待办</LedgerLabel>
          <Notice
            v-for="(alert, i) in data.alerts"
            :key="i"
            v-show="!dismissed.has(i)"
            :tone="alertTone(alert.type)"
            closable
            @close="dismissed.add(i)"
          >{{ alert.message }}</Notice>
        </section>

        <!-- 近 7 日支出 -->
        <section class="surface p-4">
          <LedgerLabel>近 7 日支出</LedgerLabel>
          <div v-if="hasTrend" class="h-32 -ml-1">
            <Line :data="trendChartData" :options="trendChartOptions" />
          </div>
          <EmptyState v-else compact icon="chart" title="这一周还没有支出" description="记一笔之后这里会出现趋势曲线" />
        </section>

        <!-- 最近交易 -->
        <section class="sheet">
          <header class="flex items-center justify-between px-3.5 py-2.5"
                  style="border-bottom: 1px solid var(--color-rule); background: var(--color-paper-sunk)">
            <div class="flex items-baseline gap-2 min-w-0">
              <span class="ledger-label ledger-label-solid text-[0.6875rem] font-semibold tracking-[0.06em]"
                    style="color: var(--color-ink-3)">最近交易</span>
              <!-- 说清范围：这一列取的是**全库最新**，不随上方周期变。
                   不写的话「本月已记 0 笔」正下方列着几笔账，用户会以为是 bug。 -->
              <span class="text-[0.625rem]" style="color: var(--color-ink-4)">
                {{ period.isCurrent ? '不限当前周期' : `${period.month} 月内` }}
              </span>
            </div>
            <router-link to="/ledger" class="act">全部 →</router-link>
          </header>

          <EmptyState
            v-if="!data.recent_transactions.length"
            compact
            ruled
            icon="pen"
            title="还没有交易记录"
            description="在上面写一句话就能记一笔"
          >
            <router-link to="/" class="btn btn-primary btn-sm">去记一笔</router-link>
          </EmptyState>

      <template v-else>
        <SheetRow
          v-for="tx in data.recent_transactions"
          :key="tx.id"
          clickable
          @click="openRecentTx(tx)"
        >
          <span class="tx-icon" aria-hidden="true">{{ tx.category_icon || '📦' }}</span>
          <span class="min-w-0 flex-1">
            <span class="block text-[0.8125rem] truncate" style="color: var(--color-ink-1)">
              {{ tx.description || tx.category_name }}
            </span>
            <span class="block text-[0.6875rem] truncate" style="color: var(--color-ink-3)">
              {{ tx.account_name }} · {{ tx.date.slice(5, 10) }}
            </span>
          </span>
          <Money
            :value="tx.amount"
            :tone="tx.type === 'expense' ? 'expense' : tx.type === 'income' ? 'income' : 'neutral'"
          />
        </SheetRow>
      </template>
        </section>
      </div>

  <!-- ═══ 侧栏 ═══ -->
      <aside class="space-y-6 lg:sticky lg:top-6 min-w-0">
        <!-- 资产配置 -->
        <section class="surface p-4">
          <LedgerLabel>
            资产配置
            <template #end><router-link to="/assets" class="act">详情</router-link></template>
          </LedgerLabel>

          <template v-if="assetRows.length">
            <!-- 堆叠条 -->
            <div class="flex h-1.5 rounded-full overflow-hidden gap-px mb-3">
              <div v-for="a in assetRows" :key="a.type"
                   :style="{ width: a.percent + '%', background: a.color }" />
            </div>
            <ul class="space-y-2">
              <li v-for="a in assetRows" :key="a.type" class="flex items-center gap-2">
                <span class="w-2 h-2 rounded-xs shrink-0" :style="{ background: a.color }" aria-hidden="true" />
                <span class="text-xs flex-1 truncate" style="color: var(--color-ink-2)">{{ a.label }}</span>
                <Money :value="a.total" sign="none" size="sm" tone="muted" />
                <span class="text-[0.625rem] amt w-8 text-right" style="color: var(--color-ink-4)">{{ a.percent }}%</span>
              </li>
            </ul>
          </template>

          <!-- 空态：按服务端判定的状态选，**不猜**。
               不要写「还没有账户」：账户可能都在，只是没记过余额，那样写会让用户
               以为数据丢了（同一轮的同类文案问题）。
               也不能让「全是负债」落到「还没记余额」上——用户明明记着，只是没有正资产。
               「没记余额」也要分两种：已有账户 → 去**记余额**；一个账户都没有 → 去**添加账户**。 -->
          <EmptyState v-else-if="cluster.compositionState === 'no_readings'" compact
                      icon="wallet" :title="hasAccounts ? '还没有记过余额' : '还没有余额读数'"
                      :description="hasAccounts ? '记一次余额后这里会显示资产分布' : '添加账户后这里会显示资产分布'">
            <router-link v-if="hasAccounts" to="/assets" class="btn btn-outline btn-sm">去记余额</router-link>
            <router-link v-else to="/settings" class="btn btn-outline btn-sm">去添加</router-link>
          </EmptyState>
          <EmptyState v-else-if="cluster.compositionState === 'no_positive_assets'" compact
                      icon="wallet" title="没有可构成的资产"
                      description="余额为 0 或全是负债，没有可显示的资产构成。">
            <router-link to="/assets" class="btn btn-outline btn-sm">去记余额</router-link>
          </EmptyState>
          <!-- 读数还在路上：中性骨架，不说任何关于用户的事实 -->
          <div v-else-if="cluster.compositionState === 'pending'" class="space-y-2" aria-busy="true">
            <div class="skeleton h-3" style="width: 62%" />
            <div class="skeleton h-3" style="width: 44%" />
          </div>
          <p v-else-if="cluster.compositionState === 'error'" class="text-xs" style="color: var(--color-ink-3)">
            资产构成读不到，稍后重试。
          </p>

          <!-- 负债块**独立于**资产行：它不能被 `assetRows.length` 带着一起隐藏——
               纯负债用户没有任何正资产行，欠款金额恰恰最该显示。 -->
          <div v-if="liabilityRows.length" class="mt-3 pt-3 space-y-1.5"
               :style="assetRows.length ? 'border-top: 1px dashed var(--color-rule)' : ''">
            <div v-for="l in liabilityRows" :key="l.type" class="flex items-center justify-between gap-2">
              <span class="flex items-center gap-2 min-w-0">
                <span class="w-2 h-2 rounded-xs shrink-0" :style="{ background: l.color }" aria-hidden="true" />
                <span class="text-xs truncate" style="color: var(--color-ink-2)">{{ l.label }}</span>
                <span class="text-[0.625rem]" style="color: var(--color-ink-4)">{{ l.count }} 个账户</span>
              </span>
              <Money :value="l.total" size="sm" tone="expense" />
            </div>
          </div>
        </section>

        <!--
          以前这里还有一张「回收站」卡片，但侧栏「系统 › 回收站」是同一个功能——
          同一个功能两个入口，用户会犹豫该点哪个。仪表盘只该放财务读数，
          回收站不属于「结算」，所以去掉了。入口仍在侧栏。
        -->
      </aside>
    </div>
  </div>
</template>

<style scoped>
.dash-masthead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid var(--color-rule);
}
</style>
