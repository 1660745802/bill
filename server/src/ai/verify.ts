/**
 * 通知文本的机械校验层
 *
 * 这一层**不做语义判断**，只做可判定的字符串判定。分工是：
 *   - prompt / 模型负责「这是不是一笔交易」（语义，模型擅长）
 *   - 这一层负责「这个数字站不站得住」「这段文字是不是纯噪声」（确定性判定，模型不可靠）
 *
 * 为什么不能靠 prompt：让概率模型执行「金额必须带货币单位」这种确定性任务，
 * 每次都会漏。线上实测 W38 起 16 个无佐证金额里 13 个真的进了账本。
 *
 * 本文件里的所有规则都从真实数据反推，正反例见 tests/ai/verify.test.ts。
 * 改任何一条规则前先跑那两个测试。
 */

/** 账目项的最小形状（与 AI 返回、quickParse 返回兼容） */
export interface VerifyItem {
  type: string
  amount: number   // 单位：分
  description?: string
  date?: string
  [k: string]: unknown
}

export type Tier = 0 | 1 | 2 | 3 | 4

export interface ClassifyResult {
  /** 0/4 = 丢弃；1 = 正常调 AI；2/3 = 调 AI 但需要佐证 */
  tier: Tier
  reasons: string[]
}

/* ══════════════════════════════════════════════════════════
   一、金额抽取
   ══════════════════════════════════════════════════════════ */

/**
 * 抽出原文里「带货币单位」的金额集合（元为单位，保留 2 位）。
 *
 * 三个必须注意的地方，都是被真实数据打出来的：
 * 1. 千分位：先剥掉 `1,173.20` 的逗号，否则会抽成 173.2。
 *    剥的时候不能用 `\b` 收尾——Python/JS 里「元」是 \w，`\d{3}\b` 在
 *    `1,173元` 上不成立。（本项目是 TS，这里用 `(?!\d)` 等价写法。）
 * 2. 单位在数字**前**：`人民币2.00` / `RMB 100.00` 同样是有效写法。
 * 3. 只认 ¥￥ 与这些词，不认「分/角/毛」——通知里几乎不出现，误伤风险大于收益。
 * 4. 畸形数字必须抽不出值，而不是抽出错值（kiro 审查发现）：
 *    `2.555元` 曾被抽成 555（`.55` 匹配失败后正则回退到 `555元`），
 *    `1,23元` 曾被抽成 23，`3块5` 曾被抽成 3。
 *    做法：数字左侧不许紧邻数字/小数点/逗号（千分位剥完剩下的逗号就是畸形分组），
 *    单位右侧不许紧邻数字。
 */
/**
 * 金额数字：**自己吞千分位**，不依赖任何外部预处理。
 *
 * ⚠️ 这里曾经是「先把文本里的千分位逗号剥掉（`stripThousands`）再匹配」——
 * 而那一步**没写进下发给客户端的 precheck 契约**，于是同一段
 * `…支出(跨行汇款)1,000元，余额24,210.99元。` 服务端算 `money` 命中（tier1），
 * 客户端按 pattern 原文匹配不到（tier3）：**两端计数不可比**，且同类分歧换条文本
 * 就可能变成 P0 误杀（客户端 tier4 直接拦）。
 *
 * 修法选「让 pattern 自足」而不是「把预处理写进契约」：跨端契约里**少一个隐式步骤**
 * 就少一处漂移面——pattern 即完整规格（`\d{1,3}(?:,\d{3})+` 支路覆盖千分位）。
 */
/**
 * **空白字符类**：JS `\s` 的完整等价集合，显式写出来。
 *
 * ⚠️ 为什么不能直接用 `\s`：JS 的 `\s` 是 **Unicode 空白**（含 U+3000 全角空格、U+00A0 NBSP、
 * U+FEFF 等），而 **Java/Kotlin 的 `\s` 默认只有 ASCII** `[ \t\n\x0B\f\r]`。
 * 这些 pattern 会**原样下发**给客户端编译，于是 `RMB　100`（全角空格）在服务端算金额、
 * 在客户端不算 → tier 分叉、⑤ 计数不可比；极端情况（长文本且无动词）客户端落 `no_signal` → **误杀**。
 * 这是同类事故的第三例（前两例：`gi` 丢标志、千分位剥逗号）。
 * 显式列出后：**服务端行为不变，两端语义一致**（Java 同样支持 `\uXXXX` 与区间）。
 */
const WS = String.raw`[ \t\n\x0B\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`
const WS_STAR = `${WS}*`

const MONEY_NUM = String.raw`(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`

const MONEY_RE = new RegExp(
  String.raw`[¥￥]${WS_STAR}(${MONEY_NUM})(?!\d)` +
    String.raw`|(?:人民币|RMB|CNY)${WS_STAR}(${MONEY_NUM})(?!\d)` +
    String.raw`|(?<![\d.,])(${MONEY_NUM})${WS_STAR}(?:元|圆|块钱|块|人民币|RMB|CNY)(?!\d)`,
  'gi',
)

/** 原文里所有「带货币单位」的金额（元） */
export function extractMoneyAmounts(rawInput: string): Set<number> {
  const out = new Set<number>()
  for (const m of (rawInput || '').matchAll(MONEY_RE)) {
    const g = m[1] ?? m[2] ?? m[3]
    if (g == null) continue
    const n = Number(g.replace(/,/g, '')) // 千分位只用于对齐，取值前必须去掉
    if (Number.isFinite(n)) out.add(Math.round(n * 100) / 100)
  }
  return out
}

/* ══════════════════════════════════════════════════════════
   二、关键词匹配
   ══════════════════════════════════════════════════════════ */

/**
 * 数字感知的关键词匹配器。
 *
 * 中文没有词边界，朴素子串匹配会出灾难性误伤：
 *   `0元` 是 `3.90元` / `4.20元` / `16.90元` 的**子串**。
 * 第一版规则没加边界，直接把 213 条银行通知判成了营销文案。
 * 所以所有关键词前后都不能紧邻数字或小数点。
 */
function keyword(...words: string[]): RegExp {
  const alt = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return new RegExp(`(?<![\\d.])(?:${alt})(?![\\d.])`)
}

/**
 * 语义动词的匹配器：**不套数字边界**。
 *
 * 踩过的坑：把 keyword() 的右边界 `(?![\d.])` 也用在 `消费`/`扣款`/`到账` 上，
 * 结果 `招行信用卡消费32.50人民币` 判不出动词，被降成 tier2（money_only）。
 * 而「动词后面紧跟一个数字」恰恰是银行通知最常见的写法。
 *
 * 边界是为**带数字的关键词**（`0元`）准备的——防止它命中 `3.90元` 的子串。
 * 语义词不含数字，套边界只会造成漏判。
 */
function verb(...words: string[]): RegExp {
  const alt = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return new RegExp(`(?:${alt})`)
}

/** 交易动词：说明「这是一笔资金流动」 */
const PAYMENT_VERB = verb(
  '支付成功', '付款成功', '已支付', '扣款', '扣费', '消费', '到账', '入账', '收款',
  '转账', '退款', '缴费', '还款', '充值', '代扣', '已付', '支出', '付款', '免密',
  '快捷支付', '动账', '入账工资',
  // 报销/退货：同样是「资金真的动了」，且 category-matcher 已把它们映射到「退款」。
  // 漏了它们时「报销500」既无货币单位又无动词 → tier 4 → 在调模型前就被丢，
  // 用户看到「AI 没听出账目」而模型根本没见过这句话。
  '报销', '退货',
)

/**
 * 手打短句里「光秃秃的数字」也是金额信号（≥2 位，避免「1 个」「第 3 天」误伤）。
 *
 * 为什么必须有这条：quick-parser 的注释里明确写着「低置信 → 交给 AI」的例子——
 * `肯德基45`、`小米商城299`、`房租5000`、`报销500`——它们既无货币单位也无交易动词，
 * 在分流里落 tier 4，于是**模型从来没被问过**。而用户看到的是一句
 * 「AI 没听出账目」：明明说了「房租5000」，却被告知没听出来。
 *
 * 长度门关是必要的：通知/广告动辄上百字，把它们全部放去调模型就等于
 * 取消预筛（线上 53% 的收益）。而手打输入都在 30 字以内——
 * 这个阈值直接沿用 quick-parser 自己的分界（`> 30 字 → 交给 AI`）。
 *
 * ⚠️ **这条信号只在 manual 通道成立**（线上事故 2026-10-16）。
 *
 * 它是为「手打短句」设计的，但通知侧 100% 只产噪声：全表 104 条**唯一**靠它进来的
 * 记录里，15 条 success 全是手动短句（`工资50`/`吃饭花了456`/`电费99.5`/`午饭22`/
 * `饭卡充值500`/`妹11.07 [转账]`），89 条通知侧全是空结果，**一条真账都没有**——
 * 形态是群编号 `209[嗨]`、手机号 `18504204877`、`预计12:33送达` 的 `12`、
 * `90%的用户已更新` 的 `90`。当天的 26/29 次空结果全是它放行的。
 *
 * 所以它不再是「一条不分来源的信号」，而是**带 channel 约束的信号**：
 * `BARE_AMOUNT_CHANNELS = ['manual']`。nls/sms/a11y 一律不吃它，
 * 手动短句一条不丢（那 15 条 success 就是下界护栏）。
 *
 * 这也让「channel 只做统计维度、不参与任何判据」这句老话第一次有了例外，
 * 原因是它对：判据必须知道这条信号是为哪个入口设计的，否则就是拿手打规则去筛通知。
 */
const BARE_AMOUNT_RE = /(?<![\d.])\d{2,}(?:\.\d{1,2})?(?![\d.])/
const BARE_AMOUNT_MAX_LEN = 30
/** `bare_amount` 成立的入口。`manual` 之外的通道都不认这条信号。 */
export const BARE_AMOUNT_CHANNELS = ['manual'] as const

/**
 * 强噪声：命中即丢，不看有没有金额。
 * 只放「即使文本里有金额也绝不可能是一笔新交易」的形态。
 */
const STRONG_NOISE: { name: string; re: RegExp }[] = [
  // 社交红包：金额数字来自群名/昵称（线上真实案例：`209[嗨] [QQ红包]...` → 记成 ¥209）
  { name: 'social_redpacket', re: new RegExp(String.raw`\[(?:QQ|微信|支付宝)红包\]|群发红包|口令红包|红包${WS_STAR}[:：]`) },
  /**
   * 券面额被当成到账金额。
   *
   * 线上真实事故（`~/.bill` 1444 条日志里 30 条含「红包」，其中 18 条被编成
   * income，占 60%）：`支付宝卡包 你有淘宝闪购10元红包今晚失效`
   * → 模型输出 `{"type":"income","amount":10,"category":"红包"}`，一分没到账。
   *
   * 上面那条 social_redpacket 只认 `[QQ红包]` / `红包：` 这两种带括号或冒号的
   * 写法，而真实通知绝大多数是「10元红包」这种平铺写法，一个都拦不住。
   *
   * 判据是**券的名词 + 邀约/发放语境**同时出现（顺序不限）：
   * `10元红包今晚失效`、`受邀用户领5元话费红包`、`恭喜获得酒店最高减200元券`、
   * `缴费达标领至高5元微信立减金` —— 里的金额是券面值，不是到账金额。
   *
   * 放进 STRONG 而非 WEAK 是因为这些通知都带支付动词（「缴费」「到账」），
   * 会先被判成 tier1 正向信号，WEAK 那条分支根本走不到。
   *
   * 「到账」刻意**不在**语境词表里：`收到红包已到账` 是真实收入，挡不得。
   */
  {
    name: 'coupon_facevalue',
    re: /立减金|(?:(?:红包|券|京东卡|购物卡|礼品卡|卡券)[\s\S]{0,20}?(?:最高减|满减|直减|领取|去领|获得|恭喜|受邀|优惠|专属|失效|过期|作废|到期|待领|即将|名额有限|点击参与)|(?:最高减|满减|直减|恭喜|受邀|专属优惠|名额有限)[\s\S]{0,20}?(?:红包|券|京东卡|购物卡|礼品卡))/,
  },
  /**
   * 招募/活动广告里承诺的奖励，不是到账金额。
   *
   * 线上真实事故：`在线寻找手游玩家 参加访谈任务，获得 200 元京东卡！`
   * → 模型输出 `{"type":"income","amount":200,"category":"兼职"}`，
   * 这笔**真的落进了账本**（transactions id=644，¥200 虚增收入）。
   *
   * 放 WEAK_NOISE（只在没有「金额+交易动词」正向信号时才生效），所以
   * `退款到账200元` 这类真收入不受影响。
   */
  { name: 'reward_ad', re: /(?:访谈|调研|问卷|招募|寻找玩家|内测|公测|试玩|招募令|任务奖励|领取奖励|加群|扫码进群|推广|代理|加盟)/ },
  // App 自身的统计通知回环（线上真实案例：`【记账日报】昨日支出220.00元，共2笔` → 被拆成 110+110）
  // 注意：这里只认 App 自己的报表标记，不认通用的「共N笔」——那个归 fabricated_split 管，
  // 两者混在一起会让平摊检测这条路径永远走不到（真踩过）。
  { name: 'self_report', re: /记账日报|昨日支出|本月支出|本周支出|上周支出/ },
  // 订单状态推送：这笔已经记过了，这条只是状态更新
  //
  // 线上真实事故（2026-10-16）：一笔外卖订单产生 **7 条** AI 调用 —— `订单将在12:15
  // 自动取消 等待支付`、`预计12:33送达 商家已接单`、`骑士已接单`、`骑士正在配送`×4。
  // 这四条全是 STRONG_NOISE（已有正向金额信号也照丢，这正是它该在强噪声位的原因），
  // 但 `预计/12:33` 里的 `12` 会被 bare_amount 捞成 tier2、调模型、再返回空。
  // 补的是「配送进度推进」这半边：骑士状态、时间承诺、订单关闭。
  //
  // ⚠️ 词表只收**推送形态**，不收订单页的静态文案。护栏连抓两次：
  //   1. `商家接单`（裸词）误杀 `订单支付成功 等待商家接单 实付 ¥128.00`；
  //   2. `待付款` 误杀 `美团外卖 待付款 ¥45.00 立即支付` —— 待付款页是**用户刚付完
  //      钱回看的那一条**，金额正是要记的，不能当状态推送丢。
  // 所以只收带「已 / 正在 / 即将」的状态推进词。
  // `a11y-embedded-order-paid` / `a11y-pending-payment-page` 就是这两条的护栏。
  //
  // ⚠️ 第二段不能走 keyword()：它带数字边界 `(?<![\d.])`，而 `订单将在12:15自动取消`
  // 的「自动取消」前面正是 `5`，边界一挡就漏（护栏当场报 tier2）。所以超时/关闭这半边
  // 显式写正则，并要求前缀是订单主语。
  //
  // ⚠️ `已送达` 上线当天就抓到一个误杀：`【9月话费账单已送达】便民服务，一键查询上月
  // 账户消费情况` —— 话费账单**不含金额**，被裸词「已送达」判成订单状态丢弃。
  // 所以「送达」类一律要求配送主语（订单/包裹/商品/外卖/快递/骑手/骑士），
  // 真实推送 `预计12:33送达 骑士正在配送` 由 `骑士` + `正在配送` 覆盖，不依赖裸词。
  { name: 'order_state', re: new RegExp(
    keyword('加入购物车', '立即购买', '去支付', '确认订单', '查看物流', '再次购买', '已签收', '待发货', '待收货', '提交订单', '交易已取消', '申请售后', '商家已接单', '骑手已接单', '骑士已接单', '骑手已取货', '骑士已取货', '正在配送', '配送中').source
    + '|(?:订单|交易|购物车)[^，。！？]{0,24}(?:自动取消|超时未支付|超时关闭|自动关闭)'
    + '|(?:订单|包裹|商品|外卖|快递|骑手|骑士)[^，。！？]{0,12}(?:已送达|已签收|配送中|即将送达|预计送达)',
  ) },
  // 微信分享卡片：好友转发的商品/文章链接不是账单
  //
  // 线上真实事故（2026-12-19/20）：两条微信好友分享的拼多多商品卡片
  //   `好友A [链接] 388.9元 【示例】羽绒服女短款… 拼多多`
  //   `好友A [链接] 22.39元 【示例】毛绒饰品挂件钥匙扣礼物 拼多多`
  // 带「xx元」→ tier2(money_only) 调模型 → 模型把商品价当 expense 入库。
  // 库里含 `[链接]` 的解析记录共 7 条：5 条本就判 empty，2 条误编，真账单 0 条 →
  // 整类强噪声（且分享卡片格式固定带 `[链接]` 标记，银行/支付账单不会有）。
  { name: 'share_link', re: /\[链接\]/ },
  // 垃圾短信
  { name: 'spam_sms', re: keyword('退订', '贷款', '借款', '提额', '回复TD', '点击链接') },
]

/**
 * 弱噪声：只在**没有正向信号**时才生效。
 * 曾经让弱噪声压过正向信号，结果误杀了
 * `支付成功 ￥30.26 支付成功 回首页 好想来零食乐园 完成`（`首页` 命中了）。
 */
const WEAK_NOISE: { name: string; re: RegExp }[] = [
  { name: 'marketing', re: keyword('双11', '双十一', '开抢', '预售', '加赠', '赠品', '优惠券', '神券', '秒杀', '闪购', '拼团', '满减', '立减', '直降', '到手', '价保', '返现', '一分钱', '一分钱领', '待领取', '即将失效', '余额即将不足', '余额有变动', '还款日', '京东卡', '礼品卡', '购物卡', '现金奖励', '任务') },
  // 0 元诱导：`0元领` `0元兑` `0元购`；`0元` 必须带前后边界，否则命中 `3.90元`
  { name: 'zero_yuan', re: new RegExp(String.raw`(?<![\d.])0${WS_STAR}元(?:兑|领|购|买|花|起|下单|抽奖)(?![\d.])`) },
  { name: 'unrelated', re: keyword('点赞', '关注', '转发', '群发', '朋友圈', '聊天', '视频通话', '直播', '首页', '空间') },
  /**
   * 仪表盘式读数：网速 / 流量 / 下载进度。
   *
   * 线上真实事故（2026-10-16 查 `ai_parse_logs`）：Clash 每分钟发一条
   * `clash-profile 916B/s↑ 430B/s↓`，24h 内 **319 条**（当天 341 条解析日志的 94%）
   * 全部来自 `com.follow.clash`，avg 5.8s，**全部空结果**——7 天烧掉约 44 分钟 AI 时间，
   * 并把 `/api/ai/parse` 的 20 次/分钟限流打爆（22 次 429）、打出 3 次 60s 超时 504。
   *
   * 漏挡原因不在本规则，而是 `bare_amount`（tier2）：这些文本 24~30 字、含 `916`/`100`
   * 这类**光杆数字**，长度 ≤30 → 判「值得问模型」。所以必须单独认掉这类形态。
   *
   * 判据是「传输速率单位」或「进度百分比」这一整类仪表盘写法，与金额无关：
   * 数字后面必须跟 `/s`、B/KB/MB/GB 速率单位、或 `%`，
   * 绝不含货币单位，所以 `支出 60KB/s` 这种真账（不存在）也不受影响；
   * 更重要的是本条在**弱噪声位**，tier1（有金额+交易动词）先行返回，
   * 「退款到账 100 元」这类真收入照旧调模型。
   */
  { name: 'traffic_meter', re: new RegExp(String.raw`\d+(?:\.\d+)?${WS_STAR}(?:[KMGTP]i?B|KB|MB|GB)${WS_STAR}/${WS_STAR}s|[↑↓]|进度${WS_STAR}\d+${WS_STAR}%|正在下载|正在加速|加速中|剩余${WS_STAR}\d+`, 'i') },
]

/* ══════════════════════════════════════════════════════════
   二·附：预筛判据的对外导出（供 lib/precheck.ts 派生 `precheck` 下发，契约 §3）

   为什么导出的是 `pattern`（正则源码）而不是让另一端手抄：
   客户端要能在**发请求前**跑同一套判据、并用同一 `rule_id` 计数（否则 ⑤ 上报
   与服务端 53% 没法比）。手抄两份词表必然会漂移，所以这里只暴露「同一份常量」。

   ⚠️ 暴露即意味着这些正则要进客户端的 JS/Kotlin 交集子集：实测本文件用到的是
   `(?<![\d.])` / `(?!\d)` 这类**单字符类有界 lookaround**（Java 要求 lookbehind 定长，
   单字符类是安全的），不是变长 lookbehind。所以交集子集允许有界 lookaround、
   仍禁变长 lookbehind / 命名组 / `\p{}` / possessive / 内联 flags（详见 lib/notification-rules.ts 校验）。
   ══════════════════════════════════════════════════════════ */

/**
 * 判据链依赖的三个「信号」正则 + 短句阈值（客户端照此复现同一链）。
 *
 * ⚠️ **必须连 `flags` 一起发**：`MONEY_RE` 带 `gi`，只发 `.source` 会把大小写不敏感
 * 丢掉（`rmb 100` 在服务端算金额、在客户端就不算），两个端口径就分叉了。
 * 允许的 flags 仅 `g`/`i`/`m`：`u`/`y`/`s` 语义在 JVM 上没有对应物。
 */
export const INBOUND_SIGNAL_SOURCES = {
  money: { pattern: MONEY_RE.source, flags: MONEY_RE.flags },
  verb: { pattern: PAYMENT_VERB.source, flags: PAYMENT_VERB.flags },
  bare_amount: {
    pattern: BARE_AMOUNT_RE.source,
    flags: BARE_AMOUNT_RE.flags,
    /**
     * 这条信号**只在这些入口成立**（本次新增，客户端要跟着认）。
     *
     * `manual` 的意思不是「用户手打的字面量」，而是「这个信号是为手打短句设计的」：
     * nls / sms / a11y 三个通知入口不吃它（见 `BARE_AMOUNT_CHANNELS` 的事故说明）。
     *
     * 不下发这个字段的老客户端会**忽略**它、继续在通知侧用 bare_amount 放行——
     * 那是安全方向（多调模型，不会误杀）。所以这个字段可以随服务端先发，客户端后跟。
     */
    channels: [...BARE_AMOUNT_CHANNELS],
  },
  bare_amount_max_len: BARE_AMOUNT_MAX_LEN,
} as const

/** 强噪声规则（顺序即判据顺序） */
export const STRONG_NOISE_RULES: ReadonlyArray<{ name: string; pattern: string; flags: string }> =
  STRONG_NOISE.map((r) => ({ name: r.name, pattern: r.re.source, flags: r.re.flags }))

/** 弱噪声规则（顺序即判据顺序；只在没有正向信号时才生效） */
export const WEAK_NOISE_RULES: ReadonlyArray<{ name: string; pattern: string; flags: string }> =
  WEAK_NOISE.map((r) => ({ name: r.name, pattern: r.re.source, flags: r.re.flags }))

/* ══════════════════════════════════════════════════════════
   三、分流
   ══════════════════════════════════════════════════════════ */

/**
 * 把一条通知分到 5 个档之一。
 *
 *   档 1  有带单位金额 + 交易动词  → 正常调 AI
 *   档 2  仅金额（带单位，或短句里的光杆数字） → 调 AI，但出结果后要过佐证
 *   档 3  仅交易动词（无金额）     → 调 AI，但出结果后要过佐证
 *   档 0  命中强噪声              → 不调 AI
 *   档 4  无任何信号              → 不调 AI
 *
 * 顺序很重要：**正向信号优先于弱噪声**。理由见 WEAK_NOISE 注释。
 * 光杆数字那条排在弱噪声**之后**：短广告（`双11 5折`）仍先被营销词挡下。
 *
 * @param channel 入口。**只影响 `bare_amount` 一条信号**（见 `BARE_AMOUNT_CHANNELS`）：
 *   通知入口（nls/sms/a11y）不吃它，因为它的 104 条线上记录里 89 条通知侧全是噪声、
 *   15 条真账全是手打短句。缺省按 `manual` 处理——老调用点不传 channel 时行为不变，
 *   宁可多调一次模型（安全方向），也不能默默放掉一条手打短句。
 */
export function classifyNotification(rawInput: string, channel: string = 'manual'): ClassifyResult {
  const text = rawInput || ''

  const strong = STRONG_NOISE.find((r) => r.re.test(text))
  if (strong) return { tier: 0, reasons: [strong.name] }

  const hasMoney = extractMoneyAmounts(text).size > 0
  const hasVerb = PAYMENT_VERB.test(text)

  if (hasMoney && hasVerb) return { tier: 1, reasons: ['money+verb'] }

  const weak = WEAK_NOISE.find((r) => r.re.test(text))
  if (weak) return { tier: 0, reasons: [weak.name] }

  if (hasMoney) return { tier: 2, reasons: ['money_only'] }
  // 短句里的光杆数字：也当金额信号（tier 2 = 调模型，但出结果要过佐证）。
  // 仅限手动入口：通知里的光杆数字是群编号、手机号、时间、百分比（见上）。
  if (
    (BARE_AMOUNT_CHANNELS as readonly string[]).includes(channel)
    && text.trim().length <= BARE_AMOUNT_MAX_LEN
    && BARE_AMOUNT_RE.test(text)
  ) {
    return { tier: 2, reasons: ['bare_amount'] }
  }
  if (hasVerb) return { tier: 3, reasons: ['verb_only'] }
  return { tier: 4, reasons: ['no_signal'] }
}

/** 该不该为这条文本调用模型 */
export function shouldCallAi(c: ClassifyResult): boolean {
  return c.tier === 1 || c.tier === 2 || c.tier === 3
}

/** 该不该在解析结果出来后强制做金额佐证 */
export function requiresCorroboration(c: ClassifyResult): boolean {
  return c.tier === 2 || c.tier === 3
}

/* ══════════════════════════════════════════════════════════
   四、金额佐证 + 两条硬规则
   ══════════════════════════════════════════════════════════ */

/** 金额是否在原文里带货币单位出现过 */
export function hasCorroboration(rawInput: string, amountCents: number): boolean {
  if (!Number.isFinite(amountCents)) return false
  return extractMoneyAmounts(rawInput).has(Math.round(amountCents / 100 * 100) / 100)
}

/**
 * 卡号 / 尾号 / 单号 / 验证码 / 群名后面的数字，不是金额。
 *
 * 线上真实事故：`招商银行 信用卡通知：您尾号1678的招行信用卡消费1.00人民币。`
 * AI 给出 amount=167800（¥1,678.00）——把卡号尾号当成了金额。
 * 客户端 v1.5.14 修过同类问题（`209[嗨] [QQ红包]`），服务端一直没补。
 */
const NON_AMOUNT_NUMBER = new RegExp(
  '(?:尾号|卡号|尾数|单号|订单号|流水号|验证码|校验码|群名|QQ号?|工号|票号)'
  + '\\s*[:：]?\\s*(\\d+(?:\\.\\d{1,2})?)',
  'g',
)

/**
 * 群名本身就是一串数字的写法：`209[嗨] [QQ红包]...`。
 * 这种数字在前面，所以上面的「关键词在前」模式匹配不到，要单独兜。
 */
const LEADING_DIGIT_GROUP = /^\s*(\d{1,6})\s*[[【][^\]】]{0,20}[\]】]/

/** AI 给出的金额是否正好等于一个「非金额数字」（卡号尾号、群名等） */
export function amountIsNonAmountDigit(rawInput: string, amountCents: number): boolean {
  const target = amountCents / 100
  for (const m of (rawInput || '').matchAll(NON_AMOUNT_NUMBER)) {
    if (Math.abs(Number(m[1]) - target) < 0.005) return true
  }
  const lead = (rawInput || '').match(LEADING_DIGIT_GROUP)
  if (lead && Math.abs(Number(lead[1]) - target) < 0.005) return true
  return false
}

/**
 * `共N笔` 的句式里，那个金额是**总额**，不是单笔。
 * AI 会把它按笔数平摊（线上真实事故：
 * `【记账日报】昨天共有2笔支出 昨日支出220.00元，共2笔` → 被拆成 110 + 110）。
 */
const TOTAL_WITH_COUNT = /(?:共|合计|总计)\s*(\d+)\s*笔/

/** AI 是否把一个总额按笔数平摊了 */
export function isFabricatedSplit(rawInput: string, items: VerifyItem[]): boolean {
  const m = (rawInput || '').match(TOTAL_WITH_COUNT)
  if (!m || items.length < 2) return false
  const count = Number(m[1])
  if (count !== items.length) return false
  const amounts = items.map((i) => i.amount)
  // 每一笔都相等，且都等于原文总额/笔数
  const first = amounts[0]
  if (amounts.some((a) => a !== first)) return false
  const total = first * count
  return extractMoneyAmounts(rawInput).has(Math.round(total / 100 * 100) / 100)
}

/* ══════════════════════════════════════════════════════════
   五、组合入口
   ══════════════════════════════════════════════════════════ */

export type VerifyVerdict = 'pass' | 'drop' | 'review'

export interface VerifyResult {
  verdict: VerifyVerdict
  reason: string
  /** 逐条判定，key 是该项在数组里的下标 */
  perItem: Record<number, { verdict: VerifyVerdict; reason: string }>
}

/**
 * 对 AI 的解析结果做机械校验（方案 B）。
 *
 * B 的边界很清楚：**只丢「确定是噪声」的，不动「看起来像真交易」的**。
 * 判定依据是文本形态，不是金额佐证——
 * `订单已消费 您的订单【小铁台球】39.9两小时中八已成功消费` 里的 39.9
 * 后面没有货币单位，但它是一笔真实消费（线上已落地），必须放行给客户端。
 */
export function verifyParsed(rawInput: string, items: VerifyItem[], requireCorroboration: boolean): VerifyResult {
  const perItem: VerifyResult['perItem'] = {}

  // 整段就是自通知 / 红包 / 订单态 → 全部丢
  const c = classifyNotification(rawInput)
  if (c.tier === 0) {
    items.forEach((_, i) => { perItem[i] = { verdict: 'drop', reason: c.reasons[0] } })
    return { verdict: 'drop', reason: c.reasons[0]!, perItem }
  }

  // 整段没有信号但 AI 居然抽出了金额 → 丢
  if (c.tier === 4) {
    items.forEach((_, i) => { perItem[i] = { verdict: 'drop', reason: 'no_signal' } })
    return { verdict: 'drop', reason: 'no_signal', perItem }
  }

  // 总额被按笔数平摊 → 整段丢
  if (isFabricatedSplit(rawInput, items)) {
    items.forEach((_, i) => { perItem[i] = { verdict: 'drop', reason: 'fabricated_split' } })
    return { verdict: 'drop', reason: 'fabricated_split', perItem }
  }

  let anyReview = false
  items.forEach((item, i) => {
    // 只有当这个数字**没有货币单位佐证**时，才认定它是卡号尾号。
    // `尾号1678…消费1678.00元` 这种「尾号恰好等于消费额」是真交易
    // （尾号 4 位、消费额几百上千，撞上不罕见）——kiro 审查实测发现原实现
    // 会把它无条件 drop，丢的是真钱。原事故（尾号1678 → ¥1,678）里
    // 1,678.00 没有佐证，仍然会被拦下。
    if (amountIsNonAmountDigit(rawInput, item.amount)
        && !hasCorroboration(rawInput, item.amount)) {
      perItem[i] = { verdict: 'drop', reason: 'card_digit_as_amount' }
      return
    }
    if (requireCorroboration && !hasCorroboration(rawInput, item.amount)) {
      perItem[i] = { verdict: 'review', reason: 'no_corroboration' }
      anyReview = true
      return
    }
    perItem[i] = { verdict: 'pass', reason: 'ok' }
  })

  const dropped = Object.values(perItem).filter((v) => v.verdict === 'drop').length
  if (dropped === items.length) {
    return { verdict: 'drop', reason: perItem[0]!.reason, perItem }
  }
  if (anyReview) return { verdict: 'review', reason: 'no_corroboration', perItem }
  return { verdict: 'pass', reason: 'ok', perItem }
}
