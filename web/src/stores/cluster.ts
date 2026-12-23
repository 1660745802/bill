import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '@/api/index'
import type { CompositionState, PortfolioResponse } from '@/api/types'
import { usePeriodStore } from '@/stores/period'

/**
 * 仪表读数的数据源。
 *
 * 以前 /stats/dashboard 只被 Dashboard.vue 拉一次，所以仪表读数拿不到数据，
 * 每个页面各拉各的（还拉不到彼此的）。现在它是一份共享数据：
 * 仪表读数 = 真读数（不是假图表），任何页面都能就地拿到同一份口径。
 */
export const useClusterStore = defineStore('cluster', () => {
  const data = ref<any>(null)
  const loading = ref(false)
  const error = ref('')
  const updatedAt = ref<number | null>(null)
  const freshTick = ref(0)
  const loadedPeriod = ref<string | null>(null)
  const period = usePeriodStore()
  // reset 是用户会话边界：旧请求的成功、失败及 finally 都不得再写状态。
  let generation = 0

  async function load(force = false) {
    const targetPeriod = period.current
    const periodChanged = loadedPeriod.value !== targetPeriod
    // 切换周期时允许立刻发起新请求，丢弃旧周期的在途回包
    if (loading.value && !periodChanged && !force) return
    // 同周期 30 秒内不重复打：仪表读数最怕「刷新一下数字就跳」，抖动比慢更烦
    if (!force && !periodChanged && data.value && updatedAt.value && Date.now() - updatedAt.value < 30_000) return
    generation += 1
    const requestGeneration = generation
    loading.value = true
    void loadPortfolio()
    try {
      const res = await api.get('/stats/dashboard', {
        params: { year: period.year, month: period.month },
      })
      if (requestGeneration !== generation) return
      if (res.data.code === 0) {
        data.value = res.data.data
        loadedPeriod.value = targetPeriod
        updatedAt.value = Date.now()
        error.value = ''
      } else {
        /* HTTP 200 但 code != 0 也算失败。以前这里静默跳过：error 保持空串、
           data 还是旧值，UI 根本看不出读数拉取失败过（“故障被伪装成正常”）。 */
        error.value = res.data.message || '读数拉取失败'
      }
    } catch (e: any) {
      if (requestGeneration === generation) error.value = e.response?.data?.message || '读数拉取失败'
    } finally {
      if (requestGeneration === generation) loading.value = false
    }
  }

  /* ── 读数 1：净资产 ──
     **只读 portfolio**，不再和 dashboard 仲裁。

     portfolio 是行源模型（每个活跃账户一行），只要请求成功它**永远有答案**，
     含 0。「它没有数据」不是一种状态，所以不存在「二选一」。

     曾经这里有两个数据源、`empty` 当开关：零快照（从没手填过快照，但 017 之后
     余额已经记在 `accounts.balance` 上）的用户会回落到 dashboard 的 Σbalance ——
     那是不含持仓市值的另一个口径，实测净资产 ¥114,170 被显示成 ¥28,000。
     现在唯一口径 = Σ(现金 + 持仓市值)，由服务端一次算好。
   */
  const portfolio = ref<PortfolioResponse | null>(null)
  /** 传输状态：pending = 还在飞；error = 失败且无缓存（读数不可知） */
  const portfolioState = ref<'pending' | 'ready' | 'error'>('pending')

  async function loadPortfolio() {
    const requestGeneration = generation
    /** 失败 = 传输报错 **或** HTTP 200 但 `code != 0`。两者同等对待。 */
    const unavailable = () => {
      if (requestGeneration === generation && portfolio.value == null) portfolioState.value = 'error'
    }
    try {
      const res = await api.get('/assets/portfolio')
      if (requestGeneration !== generation) return
      // 业务码不是 0 时也走失败路径：否则 portfolio 永远停在 pending，
      // 仪表就一直显示中性占位，既不报故障也永远不恢复。
      if (res.data.code !== 0) return unavailable()
      portfolio.value = res.data.data
      portfolioState.value = 'ready'
    } catch {
      // 失败时**不能**静默地长期拿兑底值顶上：有旧值就继续用旧值（同口径），
      // 一次都没成功过就标 error，让 UI 显示「—」。
      // D1 之后 portfolio 与 dashboard 是同一口径，兑底不再是“另一个数”；
      // 这里防的是**故障被伪装成正常**。
      unavailable()
    }
  }

  /**
   * 净资产是不是一个**下界**。
   * 有账户的持仓没取到价时，那个账户只有现金被算进来，实际值 ≥ 显示值。
   * UI 必须显示「≥¥X」而不是把下界当精确值——曾经这里是静默少算、无任何提示。
   *
   * **transient 阶段也要正确**（D1-D）：portfolio 还没到手的那几十毫秒里，
   * 显示的是 dashboard 的兑底值。以前这里只看 portfolio，于是兑底阶段
   * 恒为「完整」——一个下界被当成精确值报给了用户。
   * D1 之后 dashboard 也带这两个字段，所以两个阶段都拿得到真话。
   */
  const netWorthIncomplete = computed(() =>
    (portfolio.value
      ? portfolio.value.netWorthComplete
      : data.value?.net_worth?.netWorthComplete) === false,
  )
  const unpricedAccounts = computed<number>(() =>
    portfolio.value
      ? portfolio.value.unpricedAccounts
      : (data.value?.net_worth?.unpricedAccounts ?? 0),
  )
  /**
   * 净资产读数（分）。`null` = **不可知**，UI 必须显示「—」而不是编一个数。
   *
   * portfolio 已加载 → 它的数（唯一口径）。
   * 还在飞 → 暂时用 dashboard 的数，免得首屏先闪一个 0。
   * 加载失败 → `null`：宁可说“不知道”，也不长期静默显示一个编出来的数。
   *
   * D1 之后兑底值与最终值是**同一个口径**（都是总价值，都来自
   * `lib/portfolio.ts`），所以这里不再是「两套口径择一」，只是同一口径的
   * 两个来源先后到达。
   */
  const netWorth = computed<number | null>(() =>
    portfolio.value ? portfolio.value.netWorth
      : portfolioState.value === 'error' ? null
      : (data.value?.net_worth?.total ?? 0),
  )
  const netWorthUnknown = computed(() => netWorth.value == null)
  const netNegative = computed(() => (netWorth.value ?? 0) < 0)

  /**
   * 资产构成 —— **服务端算好的，只投影**。
   *
   * 分组（按账户总价值，不是现金）、percent、以及「没读数 / 全是负债」的空态
   * 全部是 `lib/portfolio.ts` 的口径决策（见 AssetComposition）。
   * 曾经在这里重算：漏过 percent（组件 `toFixed(0)` 抛错、构成整块不渲染），
   * 漏过空态（纯负债用户被说成「还没有记过余额」），还有一条永远走不到的死分支。
   * 本 store 不再持有任何口径，只做 key/label 重命名与空值兜底。
   */
  const assetSplit = computed(() =>
    (portfolio.value?.assetComposition?.rows ?? []).map((r) => ({
      key: r.type,
      label: r.type,
      value: r.value,
      percent: r.percent,
    })),
  )
  /**
   * 构成空态（服务端 `assetComposition.state` + 两个传输层状态）。
   * `pending` / `error` 是本 store 加的——它们是“读数还没到手 / 读不到”，
   * 不是“用户没记过账”，UI 对它们必须用中性占位而不是任何事实性文案。
   */
  const compositionState = computed<CompositionState>(() =>
    portfolio.value ? portfolio.value.assetComposition.state
      : portfolioState.value === 'error' ? 'error' : 'pending',
  )
  /** 负债（负余额账户合计）。唯一来源也是 portfolio，不再另立一套 */
  const liability = computed(() => portfolio.value?.liability ?? null)

  /* ── 读数 2：储蓄率（量程 0–100%，目标 30%） ── */
  const summary = computed(() => data.value?.summary ?? { expense: 0, income: 0, balance: 0, expense_change: null })
  const monthExpense = computed<number>(() => summary.value.expense ?? 0)
  const monthIncome = computed<number>(() => summary.value.income ?? 0)
  const monthBalance = computed<number>(() => monthIncome.value - monthExpense.value)
  const savingsRate = computed<number>(() =>
    monthIncome.value > 0 ? (monthBalance.value / monthIncome.value) * 100 : 0,
  )
  const savingsTone = computed<'ok' | 'amber' | 'redline' | 'neutral'>(() => {
    if (monthIncome.value <= 0) return 'neutral'
    if (savingsRate.value < 0) return 'redline'
    return savingsRate.value >= 30 ? 'ok' : 'amber'
  })

  /* ── 读数 3：当期支出 vs 上月（量程 0–150%，即 −100% ~ +50%；红区 120% / +20% 起） ──
     100%（0% 变化）落在 66.67% 刻度线（与上月持平），+20% 落在 80%（红线起点），
     三者严格对齐同一坐标系。 */
  const expenseChange = computed<number | null>(() => summary.value.expense_change ?? null)
  const expenseGaugePos = computed(() => {
    if (expenseChange.value == null) return 0
    return (100 + expenseChange.value) / 1.5
  })
  const expenseTone = computed<'neutral' | 'amber' | 'redline'>(() => {
    if (expenseChange.value == null) return 'neutral'
    if (expenseChange.value >= 20) return 'redline'
    if (expenseChange.value >= 5) return 'amber'
    return 'neutral'
  })

  /** 「更新于 2 分钟前」——仪表读数必须自报新鲜度，否则没人敢信 */
  const freshLabel = computed(() => {
    void freshTick.value
    if (!updatedAt.value) return '未更新'
    const s = Math.floor((Date.now() - updatedAt.value) / 1000)
    if (s < 45) return '刚刚更新'
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`
    return `${Math.floor(s / 86400)} 天前`
  })

  function tickFreshness() {
    freshTick.value += 1
  }

  /**
   * 清空读数。登出时调用：store 是同一标签页内的单例，而登出走的是前端路由
   * （不像 401 那样整页刷新），不清就会把上一个用户的净资产递给下一个登录的人。
   */
  function reset() {
    generation += 1
    loading.value = false
    data.value = null
    portfolio.value = null
    portfolioState.value = 'pending'
    error.value = ''
    updatedAt.value = null
    loadedPeriod.value = null
  }

  return {
    data, loading, error, updatedAt,
    load, reset,
    netWorth, netWorthUnknown, netNegative, assetSplit, compositionState, liability,
    portfolio, portfolioState, loadPortfolio,
    netWorthIncomplete, unpricedAccounts,
    summary, monthExpense, monthIncome, monthBalance,
    savingsRate, savingsTone,
    expenseChange, expenseGaugePos, expenseTone,
    freshLabel, tickFreshness,
  }
})
