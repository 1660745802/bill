# AIBILL Android 架构文档

> 分层、模块、API 契约、技术决策、数据模型、已知缺口。**只写现状与不变量**，
> 改动历史一律看 git（`git log -- docs/`）。怎么干活见 [CONTRIBUTING.md](CONTRIBUTING.md)。
>
> 新增设计取舍**直接写进本文对应小节**，不新增文档：文档总数维持
> README + ARCHITECTURE + CONTRIBUTING 三份。
>
> 对应代码：`app/src/main/java/com/aibill/android/` · minSdk 26 / targetSdk 35

---

## 一、架构总览

### 1.1 分层

```
Presentation   Compose UI ← ViewModel ← UiState(StateFlow)
Domain         UseCase ← Repository interface ← 纯 Kotlin Model
Data           Remote(Retrofit) ←→ Local(Room + DataStore)
```

**domain 层禁止依赖 `android.*` / `androidx.*` / `data.*`**；Entity 不出 data 层。

### 1.2 单向数据流

```
UI Event → ViewModel → Repository → [Remote / Local]
UI ← Compose State ← StateFlow ← Flow ← Repository ← Result
```

ViewModel 约定：持续状态 `StateFlow<UiState>`；一次性事件 `Channel<UiEvent>` + `receiveAsFlow()`；
进程恢复用 `SavedStateHandle.getStateFlow()`。

### 1.3 三层模型

| 模型 | 位置 | 注解 |
|---|---|---|
| DTO | `data/remote/dto/` | `@JsonClass(generateAdapter=true)` + `@Json(name=)` |
| Domain | `domain/model/` | 纯 Kotlin |
| Entity | `data/local/entity/` | `@Entity` / `@PrimaryKey` |

转换只走 Mapper，禁止跨层直接用模型。

---

## 二、模块设计

### 2.1 目录

```
com.aibill/android/
├── di/            Hilt 装配（Network/Database/Repository/Work/CoroutineScope + 各 module）
├── domain/        model / repository(接口) / usecase / record / notification / ownership / undo
├── data/          local(db,dao,entity,datastore) / remote(api,dto,interceptor) / repository(实现)
│                  record / notification / ownership / undo（domain 接口的实现）
├── presentation/  navigation / theme / components / widget / ui(11 个页面模块 + common)
├── service/       后台：通知监听、无障碍、SMS、Worker(4)、小组件、更新
└── util/          NetworkMonitor / AppLogger / AmountUtils / NotificationHelper / AiResultValidator
```

### 2.2 路由（15 条类型安全）

认证 `ServerConfig` / `Login` / `Register` · 主框架 `Home` / `Transactions` / `Statistics` / `Profile`
· 独立页 `ManualRecord` / `TransactionDetail` / `NotificationCenter` / `Settings` /
`PermissionGuide` / `CategoryManage` / `AccountManage` / `Trash`。FAB 在 4 个主 Tab 均可见。

### 2.3 四个收口 module

每个都是「interface 在 `domain/`、实现在 `data/`、外部只表达意图」。**同一判据 / 同一清单不留第二个入口。**

| module | 独占什么 | interface |
|---|---|---|
| **RecordIntake**（入账） | clientId、时钟、entity 装配、提交服务端、分类预测/学习、widget、回执、隐私档 | `intake(intent)`：4 个意图 subtype = 4 条入账路径的全部差异 |
| **NotificationPrefilter**（预筛） | 「这条通知值不值得当账」的全部判据 + 每源状态 | `evaluate(Capture): Verdict` |
| **LocalDataOwnership**（本地归属） | 哪些表归 server × account、三种处置 | `currentOwnership` / `dispose(intent)` |
| **CaptureSession**（会话协程边界） | 换号/换服务器/登出时取消在途识别，登录后恢复；嵌套任务共用同一会话票据 | `run` / `pause` / `resume` |
| **RecordUndo**（撤销） | 「这笔还撤不撤得掉」的判据与文案 | `undo(clientId): UndoOutcome` |

> 通知核心循环另有 4 个**策略 module**（解析与校验 / 评分窗口与判重 / 捕获与补偿 / AI 熔断）。
> 它们不是「收口」（没有分散的重复入口），而是把原先挤在 `NotificationProcessor` 一个类里的
> 独立策略各自拆出来，形状与归属见 §2.4。

**跨表写入**（`data/record/RecordWriter.kt`）：`RoomRecordWriter`（生产，Room 真事务）/
`DirectRecordWriter`（单测）。两个 adapter 是为了换回可测性——mockk 跑不动 `withTransaction` 的
suspend lambda。**测试里跑的是 `DirectRecordWriter`，不提供原子性，禁止接到生产**。
三步顺序（建审计行 → 写缓存行 → 回填 status + `linked_client_id`）与两表关联键由测试钉死。
它**只在服务端确认之后**被调用，因此不做网络、也不处置失败。

**不变量（所有入账路径共用）**

- **本地缓存只在服务端确认之后才写入**（见 §6.1）。成功判据、失败如何告知、无网行为
  这些**面向用户的承诺**写在 [PRODUCT.md §五](PRODUCT.md)，改之前先读那一节。
- 落库 `date` 一律 `java.time` 生成 ISO `YYYY-MM-DD`。**禁止 `SimpleDateFormat(Locale.getDefault())`**
  ——泰语 locale 写出佛历年、阿拉伯语 locale 写出非 ASCII 数字，服务端会拒收。
- `date`/`time` 取**通知到达时刻**（不是解析/入账时刻）：通知 23:40 到、服务端 00:05 才解析完时，
  这笔属于 23:40 那天（`RecordClock.at(receivedAt)`）。401 重放同理 → 补记的落回原始交易日期。
- 外部 Intent（Tasker）静默入账的 `source` 取值是 `app_notification`（服务端 `transactions.source`
  有 DB CHECK 只允许枚举内值，送 `external_intent` 会 400/500）；区分职责由
  `source_detail="tasker_quick_record"` 承担，用户可见来源名仍是 Tasker。
- `clientId` = UUID v4，是幂等与撤销的唯一凭据。

**入账路径之间的差异必须保留**（收口只搬运）：
弹窗直接确认不学习、带备注确认才学；弹窗确认隐私档写死 `false` 而 AI 自动入账读偏好；
AI 自动入账的 `source_detail` 走云控来源名映射、其余走硬编码；弹窗确认只写 `category_id`、
通知中心确认冗余写 `category_name/category_icon`；静默入账不刷 widget；
静默入账的 `client_created_at` 是无时区本地串，其余是 UTC Instant。

**手工记账不经过 RecordIntake**：它只把这一笔交给 `TransactionRepository.createTransactions`
（送服务端 + 逐条核对 `created`/`duplicates` 回执），成功即结束、失败即报错并保留表单；
它不落任何本地行，因此也不进 `pending_transactions`。

### 2.4 通知入账（核心差异化能力）

```
捕获层（adapter 只做平台翻译）
  NLS: StatusBarNotification.extras → 清洗/拼全文 → Capture
  SMS: SmsMessage[] 拼接 → Capture
  A11Y: 节点树三重条件 + 8s 防抖 + 金额|商家|页面 冷却 → Capture
        ↓
L1 预筛 NotificationPrefilter（三渠道同一套文本判据 + 每源状态）
  【A11Y 专属，链最前】账单/明细列表页（金额节点 ≥3 **且**列表词出现在页面文本前 24 字符
  标题区）→ 拦（`LIST_PAGE`；词表与阈值走云控 `a11y.list_page_keywords` / `list_page_min_amounts`，
  缺失或坏值回退内置默认；标题区窗口是客户端内置常量——真结果页底部的「查看账单」入口不得触发拦截，
  取舍是宁可漏挡、不可误杀真账）
  0 自身通知 → 1 内存去重(5s)【NLS】 → 2 空文本 → 3 系统分组摘要
  → 4 日报汇总 → 5 促销句式 → 6 营销词 → 7 账务判据
  → 8 长窗内容记忆(5min)【NLS】 → 9 AI 熔断【NLS，仅查 AiCircuitBreaker】 → 10 DB 1s 去重【NLS】
  → 11 云控 precheck（服务端同源判据：tier 0/4 拦、1-3 放行；不可用/schema 不认识降级放行）
        ↓
L2 解析与校验 NotificationInterpreter
  CategoryLearningEngine 命中 → 直接给分类；否则 AI /api/ai/parse
  → AiResultValidator 校验 → 产出候选，或明确返回 Unparsed / AuthExpired / NotATransaction
        ↓
L3 评分窗口 + 跨渠道判重 ScoredAdmission（60s 窗口）
  10s 内同金额择优；同渠道同包名同金额 = 两笔真交易；跨渠道 60s 只留最优
        ↓
L4 路由 NotificationProcessor（协调者）
  信息完整 → RecordIntake 送服务端确认 → 入账 + 回执（带撤销）
  缺信息**或服务端没确认**（没网 / 业务错误 / 鉴权）→ 待审池 + 确认通知
  AI 判定非账（空 items）→ 丢弃
  **AI 不可用/输出不可用**（服务端顶层 `outcome=unavailable`：超时 / 上游 502·504 / 格式异常 5002；
    网络/未知异常也归此）= **不确定** → **丢弃**（不落 raw、不进待审、不发通知）
    · 服务端顶层 `outcome` 把「判非账」与「AI 挂了」分开：`not_a_bill`（含模型空结果 code=5001）
      是 AI **正常回答「这不是账」**，走 AI 判定非账（不计数、不记熔断失败）
    · 让用户面对一条没有金额/分类的原文等于「形式上留痕、实质上丢弃」（用户没法审）
    · 留痕责任在**服务端** `ai_parse_logs`（完整记录 + 失败率/原因分布）；重试也归服务端
    · 本地只做两件事：计数（`client_only.unparsed_ai_failed`，进 ⑤ 上报与导出日志）+ warn（含 reason）
    · HTTP 400（入参空/超长）= **客户端请求问题**，单独计 `client_only.unparsed_input_invalid`，
      不混入 AI 失败率（服务端 `docs/server/API.md` 附录 C §10）
    · ⚠️ **不要在这里用正则判「像不像账」** —— 正则只做筛选，「是不是账」由 AI 判定（本项目核心原则）
  401 → CaptureArchive.captureAuthPending → 同号重登后 CaptureArchive.replay 重放
```

**通知中心的「忽略」可找回**：`ignored` 在窗口内仍被读出（「已忽略」折叠区），可「恢复」
（`ignored → parsed` **纯状态回滚，无入账副作用**）；刚忽略时另给一次 Snackbar 撤销。
角标只数可审的 `parsed`（历史 `raw` 仍展示与忽略，但不可审、不计入角标）。

**撤销自动入账会回写通知中心**：`RecordUndoImpl` 在服务端删除成功后，按 `linked_client_id`
把对应 `confirmed` 审计行置为 `ignored`（`NotificationRecordDao.markUndoneByClientId`，只动
`confirmed`、幂等；失败分支不碰、回写异常不改变撤销结果）。因此撤销后该笔出现在「已忽略」区，
不再算「已自动记录」；在那里「恢复」只是回到待审池，不会复活已被删掉的流水。
「已自动记录」行可点：经 `ReviewQueue.findLinkedTransactionId` 跳到既有交易详情路由，找不到关联
流水（已删除 / 老行无 `linked_client_id`）给 Toast；行内「改分类」复用详情页的分类选择行。
空列表也渲染监听健康卡，服务断开时空状态文案改为引导「去修复」。

**通知渠道**（`util/NotificationChannels.kt` 集中定义 id）：待确认 `aibill_pending_confirm_v2`（HIGH，
响铃/震动）、自动入账回执 `aibill_receipt_v2`（LOW，无声无震）、服务异常 `aibill_service_alert_v2`（HIGH）。
Android 8+ 渠道创建后重要性不可改，所以拆分只能换新 id，旧渠道 `aibill_auto_record` 不再使用也不删除。
回执带分类名；隐私模式隐藏金额、描述与来源但**保留分类**。Android 13+ 的 `POST_NOTIFICATIONS`
只在首次进入首页时请求一次（`UserPreferences.notificationPermissionAsked`），被拒后不再弹，
设置页在通知被关闭时出现「通知权限未开启」入口直达系统应用通知设置。

**核心循环的 4 个策略 module**（interface 在 `domain/notification/`、实现在 `data/notification/`；
`NotificationProcessor` 只负责按上面的顺序接线并路由）：

| module | 独占什么 | interface |
|---|---|---|
| **NotificationInterpreter** | 调 AI、`AiResultValidator`、营销后缀截断、电商描述脱敏、候选评分、分类学习命中、AI 总闸 | `read(capture): ParseOutcome` |
| **ScoredAdmission** | 同金额候选的时间窗择优、60s 跨渠道判重、认领 | `submit(candidate, onAdmitted)` |
| **CaptureArchive** | 401 会话过期的原文落库、待补偿重放、终态（解析失败不再本地留痕） | `captureAuthPending` / `replay` |
| **AiCircuitBreaker** | 每来源连续失败计数与静音窗口（白名单判据与**查询时机**仍在预筛） | `isMuted(source, now)` / `recordOutcome(source, ok, now)` |

**时间窗与顺序**：评分窗口 10s、跨渠道去重 60s（默认值来自云控 `rules.json` 的
`scoring_window_seconds` / `dedup_window_seconds`）、熔断 3 次 / 5min、内容去重 5s、
长窗记忆 5min、DB 1s（后四道只在 NLS）。

**跨端正则口径（判据必须自足）**——云控判据由服务端下发、客户端执行，两边正则方言不同，
已因此踩过三次坑，以下三条是硬约束：

1. **禁裸 `\s`**：Kotlin/Java 的 `\s` **不含 U+3000（全角空格）**，而 JS 的 `\s` 包含。
   中文支付/银行文案常写「¥　32.50」→ 用 `\s` 会**漏金额**。一律用显式空白类（含 U+3000 / NBSP /
   BOM），见 `NotificationParser.WS`；服务端侧已把「禁裸 `\s`」提到**发布期必过**。
2. **只用 JS/Kotlin 交集语法**：允许**有界** lookaround（单字符类，如 `(?<![\d.])`、`(?!\d)`）；
   **禁**变长 lookbehind / 命名组 / `\p{}` / possessive / 内联 flags（Java lookbehind 要求定长）。
3. **判据不得依赖未写进契约的预处理**：例如服务端曾对文本隐式去千分位逗号，
   客户端复现不了 → 同一文本两端判定相反。要么把预处理写进契约、两边都做，
   要么让判据自身受理（服务端后来选了把千分位支路写进 `MONEY_RE`）。

**捕获层漏斗计数**（`client_only.capture_*`）：白名单外 App、无 root、未命中成功词、排除词、金额不合法、
历史日期、防抖、页面去重 —— 这些记录**从不进预筛、也不上服务端**，是「漏账」唯一可诊断的入口。
只加计数、不改行为；`totals.notifications = blocked + passed` 的语义不变（捕获层计数只进 `counts`）。
计数**持久化**（P0-2）：热路径只改内存，未上报的计数 2s 合并落单行 JSON（DataStore），进程重启后
恢复并与新计数相加；上报 drain 后清——否则「AI 失败率」会因进程被杀系统性偏低。
**AI 侧观测**：AI 响应裁剪（`client_only.ai_extra_items`）、**AI 失败丢弃**
（`client_only.unparsed_ai_failed`，解析失败 = 不确定 → 不落待审/不打扰用户）与**入参非法**
（`client_only.unparsed_input_invalid`，HTTP 400 空/超长）各用固定上报键；
三者都**不进 `totals`**，只作 `client_only.*` 观察量（`CaptureFunnelStats` 里 `dropped.*` / `ai.*` /
`unparsed.*` 三个家族分开统计与渲染；`unparsed.*` 内再分 `ai_failed` / `input_invalid` 两桶）。

**A11Y 摘取 profile（per-App 覆盖，服务端 `docs/server/API.md` 附录 C §10）**：`a11y.merchant_labels`（全局商家标签）
与 `a11y.app_profiles.<pkg>`（成功词 / 排除词 / 金额正则 / 商家标签 / 列表页标题区长度）把
「选 / 取文本」从客户端硬编码变成云控可下发（改 `rules.json` → `content_hash` 变 → 自动重拉）。
**逐键回退**：`profile[key]` → 全局 `a11y[key]` → 内置默认；profile 未写的键必须继续用全局，
不得因出现 profile 就丢全局值。`exclude_keywords` 出现即**完全替换**该包排除词。
`profiles_schema` 缺失/≠1 → 忽略整个 `app_profiles`；单键非法（regex 编译失败 / 阈值非正）→
回退全局并 warn（带 package+key）。解析在判据快照里**只做一次**（`A11yProfileResolver`），
服务与预筛共用；它**只选/取文本，不参与「是不是账」判定**（原则 1）。

**判定顺序本身是行为**：日报/促销必须早于营销词（它们含「支出」会触发强交易特征豁免，词表拦不住）。

**四道状态闸只对 NLS 生效**（5s 去重 / 5min 记忆 / AI 熔断 / DB 1s）：它们是为 NLS 噪音
（资讯 App 反复 post、系统分组摘要单秒 10 条）发明的；而下游明写「同渠道同包名同金额 =
两笔真交易」——对 SMS/A11Y 闸住同源同文本的第二条就是丢真交易。取舍：误杀 > 多调一次 AI。

**判据数据源可替换**：生产 `CloudNotificationRuleSource`（云控 + ETag + 代际缓存）、
单测 `InMemoryNotificationRuleSource`（固定规则，零 IO）。回归护栏复用生产映射与生产链，
输入用**真载荷夹具** `notification-rules-payload.json`（服务端发布载荷的真副本，由服务端 `scripts/export-client-fixture.ts` 导出，见下段），不是复刻判据。

**云控 `precheck` 与客户端自有判据的关系**：两者是**两套分类学**（客户端：自身通知/系统摘要/
日报/促销/营销/账务判据/状态闸；服务端：tier 档位链），契约明确**不做映射表**。因此客户端在
自有判据链**之后**、调模型**之前**原样执行服务端下发的 `precheck`：命中 tier 0/4 → 拦（`BlockReason.PRECHECK`，
计数键 = 服务端 `rule_id`），tier 1-3 → 放行；无云控或 `schema` 不认识 → **降级放行**（宁可多发一次请求）。
语义与护栏见 `domain/notification/Precheck.kt` / `data/notification/PrecheckCompiler.kt`（`flags` 必须与
`pattern` 成对、`expr` 只接受封闭小语法、`bare_amount` 长度按 UTF-16 计）。

**归表 `prefilter_policy`（命中之后怎么处置，服务端可维护）**：每个拦截点用该点的 `rule_id`
（与 ⑤ 上报键同源：`PrefilterStats.clientOnlyKey` / `CaptureFunnelStats.reportKey`）查云控 `prefilter_policy`：
`block` → 丢；`forward` → **不拦、走完判据链后转发 `/api/ai/parse` 交服务端判**（原则：正则与 AI 冲突以 AI 为准）；
`sample` → 丢 + 采样上报 `POST /api/ai/capture-report`（`content_hash` 去重、每 (包,规则)/用户每天上限；
A11Y 只采命中片段、不采整页）。**缺省 = `block`**（旧快照零变化）；改归表 = 服务端改 `rules.json` →
`content_hash` 变 → 自动重拉，**免发版**。契约见服务端 `docs/server/API.md` 附录 C §11；键口径由
`PrefilterPolicyKeyAlignmentTest` 守（客户端 rule_id 闭集 ↔ 服务端归表键）。

**规则真源已归属服务端**（跨端契约见服务端 `docs/server/API.md` 附录 C）：`server/config/rules.json` 是内容真源
（进 git），服务端启动时校验 + 内容 hash 派生 ETag 后自动激活；DB 只是发布载体，admin UI 只做查看/
激活历史/回滚。客户端**不再随规则演进发版**；回归护栏读 `notification-rules-payload.json`
（服务端发布载荷的真副本，带 `content_hash`/`corpus_hash`；`server/scripts/export-client-fixture.ts` 导出，
服务端 `tests/lib/notification-rules-fixture.test.ts` 守其不陈旧）。客户端内置的 `assets/default_rules.json` 是**手写的最小冻结兜底**，只负责
「首启未拉到云控 / 服务端无激活规则」这个窗口，由 `NotificationRulesFallbackTest` 守其结构完整与可用性。
只有**新增判据类型**（如 `precheck`）才需要客户端发版——靠 schema 版本做能力协商。

**核心原则**：AI 是唯一裁判，本地只排除「100% 不是账」的垃圾；正则不面对用户，
仅用于去重层提取金额；用户看到的 = AI 确认的；去重在本地，后端零改动。

**数据来源互补**：通知监听（微信/支付宝/银行）· 短信 `RECEIVE_SMS`（银行卡）·
无障碍（支付结果页，覆盖无通知场景）。

**AI 结果校验（`AiResultValidator`）**：0 < amount ≤ 10,000,000 分（**10 万元**）·
类型合法 · 分类在本地分类表 · 描述 ≤ 200 字 · **金额必须等于原文里某个带货币单位的数字**
（防「花3得29」这类促销句式幻觉出金额）。过 = 直接入账；不过 = 待审。

**分类学习**：精确匹配 → 包含匹配；AI 入库后 `learnFromCorrection(merchant, categoryId)`；
用户改分类后反向学习。稳态命中 60-70%，显著省 AI 调用。

**金额只在成功词邻域取（`domain/a11y/AmountPicker.kt`）**：无障碍页面上「第一个金额」经常不是这笔账
——结果页同时渲染余额/可用额度/红包/立减。旧实现是全页 DFS 取首个匹配，错金额会静默入账（最贵的错误）。
现在：先定位**成功词节点**（支付成功/付款成功/交易成功…），金额与商户只从这个节点的
≤3 层邻域（`AmountPicker.MAX_NEIGHBOR_LEVEL`）里摘，候选按 `distance` 排序并**跳过
非支付标签的同级上下文**（标签词表来自云控 `a11y.non_payment_labels`，不写在代码里；
`AmountPicker.isNoise`，上下文 = 匹配点前 `CONTEXT_WINDOW` 个字符）；邻域里全是噪声时
**宁可取不到金额（转待审），也不退回全页搜索**。

**「不确定」不再静默丢弃**：AI 明确说「不是账」时，若本地有强交易证据（金额 + 支出/收入动词，
`domain/notification/UncertainBillSignal.kt`，噪声词与动词表来自云控 `processor.uncertain_*`，代码里只有结构逻辑；词表为空 = 永不转待审），
**落成待审记录并推确认通知**（`NotificationProcessor.reviewUncertain`，5 分钟同文本去重），
不自动入账。判据仍是 AI，本地只负责「别把可能是账的扔掉」。

**按包自适应准入（`domain/notification/AdaptivePackageAdmission.kt`）**：
统计每个包近 30 天的「AI 调用次数 / 命中数」（只存计数，不存正文），
**≥20 次调用且 0 命中**就不再把该包的通知交给 AI（线上约 19% 的调用来自这类纯广告推送：
`com.follow.clash` 322 次 0 命中、淘宝 51 次全空…）。三条安全阀：样本门槛 20、窗口 30 天到期重算、
静音期间本地仍跑 `UncertainBillSignal`，一出现金额+动词就**立刻放行**（真账不会被永久静音）。
**词表兼容**：新键是纯增量可选键——旧 app 忽略（继续用内置），新 app 遇旧服务端缺键则用
`assets/default_rules.json` 兜底。A11Y 渠道不受影响（线上 74/74 全命中，没有省这次调用的理由）。计数落 SharedPreferences
（`data/notification/PrefsPackageAdmissionStore.kt`，每包 `attempts|successes|windowStart`，上限 200 包）。

**健康态是三态，不是「开关开了就行」（`util/A11yLinkStatus.kt`）**：
`AutomationHealth.accessibilityConnected` 由「静态开关 + 进程内连接标志 + 心跳」合成——
国内 ROM 常在后台解绑无障碍，而系统设置里的开关**依然显示开启**，用户于是以为在记账、实际一条没记。
`A11yHeartbeat` 在服务每次处理事件时写时间戳（节流 60s，30 分钟内有心跳即视为在线，
覆盖「进程重启丢了静态标志但服务还活着」的窗口）。`accessibilityEnabled && !accessibilityConnected`
即 `AutomationHealth.Item.ACCESSIBILITY_DISCONNECTED`：首页卡片文案改为「无障碍识别已失效，需重新开启」，
权限页该项也不再是恒 `null`（从「需手动确认」改为可自动检测，并提示「关掉再打开一次」）。

#### 踩坑（改这块前必读）

- **金额分散在任意字段**：`EXTRA_TITLE/TEXT/BIG_TEXT/SUB_TEXT/INFO_TEXT` 都可能含金额，
  必须合并全文再解析，只取 `EXTRA_TEXT` 会解析成 0。
- **`sourceDetail` 不要存全文**：它会同步到后端，存来源名（"微信支付"），全文可能含私聊内容。
- **收支类型不要硬编码**：确认通知的标题/图标按 `type` 显示，收款到账是 income。
- **通知点击跳转**：`MainActivity` 必须 `launchMode="singleTop"`（否则重建 Activity 丢返回栈）；
  `navigate_to` extra 要一次性消费。
- **MIUI 测不了通知**：`adb shell cmd notification post` 不分发给 NLS，用 App 内测试按钮或真实通知。
  `MainActivity` 用 `BiometricPrompt` 必须继承 `FragmentActivity`。
- **通知文本里的营销后缀要截断**（"点击领取…"），促销句式（花N得M / 0元兑）在调 AI 前拦。
- **a11y 金额不能全页搜**：只认成功词邻域，否则余额/额度会被当成金额入账（见上文 AmountPicker）。
- **无障碍「开关开着」≠ 服务活着**：ROM 解绑后开关仍是开的，必须靠连接标志 + 心跳判在线，
  否则首页永远显示正常（见上文 `A11yLinkStatus`）。

---

## 三、API 契约

> 后端对接的唯一权威。Base URL `http(s)://<ip>:3000/api`，`Authorization: Bearer <jwt>`，
> 响应 `{ code, data, message }`，成功 `code = 0`，JSON snake_case。
> Token 30 天，无 refresh token，过期重登。分页 `page` + `page_size`。

```
POST /api/auth/register|login    GET /api/auth/me    PUT /api/auth/password
POST /api/transactions           # { items: [...] }，同 client_id 幂等 → { created, duplicates }
GET  /api/transactions           # page/page_size/start_date/end_date/type/category_id/account_id/keyword/tag
GET|PUT|DELETE /api/transactions/:id     # DELETE = 软删除
GET  /api/transactions/tags      # 标签候选
GET  /api/transactions/trash     # 回收站
POST /api/transactions/:id/restore       # 回收站恢复
DELETE /api/transactions/:id/permanent   # 彻底删除
POST /api/ai/parse               # { input } 必填；可选上下文 channel/source/title/body/received_at/hints
                                 # 响应 items 含 S3 机械抽取字段（merchant/card_tail/balance_*/time）
                                 # 与 needs_review（**服务端唯一待审阈值**）/confidence（仅展示）
                                 # 成功形态带 parse_log_id；预筛挡下/超时等形态没有（客户端不消费该字段）
                                 # **items 恒 ≤ 1**（单笔契约不变量：挑笔标准在服务端 lib/main-item.ts，
                                 #   客户端只取 items[0] 不自挑）；多余条数见 data.extra_items_dropped
                                 #   通知链路：0 笔 = 手动兜底，1 笔 = 正常入账
                                 # （POST /transactions 的 items[] 批量保留：导入/离线补传依赖）
POST /api/ai/filter-report       # { window_start, window_end, client_version, channel,
                                 #   counts:[{rule_id,count}], totals:{notifications,blocked} }
                                 # 预筛拦截计数**按窗口聚合**（每渠道一条）；`precheck.*` 与
                                 # ai_parse_filters 同口径可比，`client_only.*` 服务端无对应、不可比
                                 # best-effort：失败只记日志、下窗口原窗口重发（服务端按窗口 upsert 幂等）
GET|POST /api/categories  PUT|DELETE /api/categories/:id
GET|POST /api/accounts    PUT|DELETE /api/accounts/:id
GET  /api/stats/summary|by-category|trend
GET  /api/app/update             # 自更新检查（GitHub Release 兜底）
GET  /api/config/notification-rules      # 云控，ETag/304
GET  https://api.github.com/repos/<owner>/<repo>/releases/latest
```

后端另有 `budgets` / `settings` 资源，**客户端零消费**（无 API 接口、无 UI）；
预算属于 [PRODUCT.md §六](PRODUCT.md) 缺口 #2。

**错误码**：`0` 成功 · `401` 清 Token 跳登录 · `403` 提示 · `422` 显示 message ·
`5001` AI 结果（需看顶层 `outcome`：`not_a_bill`=判非账 / `unavailable`=不可用） · `5002` AI 输出不可用 · `-1` 网络异常（本地） · `-2` 未知错误（本地）。

**业务规则**：金额一律整数分 · `client_id` UUID v4 幂等 · `client_type="app_android"` ·
`transfer` 的 `category_id` 为 null 且不计收支 · 日期是客户端本地日期串 · `items` 单次 ≤ 50。

---

## 四、关键技术决策

| # | 决策 | 原因 |
|---|---|---|
| 1 | 金额整数（分） | 避免浮点误差 |
| 2 | Moshi + codegen | 编译期适配器，非反射 |
| 3 | DTO/Domain/Entity 三层 + Mapper | 各层职责清晰 |
| 4 | UUID v4 作 client_id | 幂等，防重复提交 |
| 5 | Token 存 EncryptedSharedPreferences | AES256_GCM |
| 6 | 无 refresh token | 自部署 30 天够用 |
| 7 | 401 走 Interceptor + AuthEventBus | UI 统一跳登录 |
| 8 | Paging 3 + page/page_size | 与 LazyColumn 集成 |
| 9 | 原生 Canvas 手绘图表 | 不引重型图表库，APK 体积敏感 |
| 10 | Room 显式 Migration，禁 `fallbackToDestructiveMigration` | 保护本地缓存与通知审计不被静默清空 |
| 11 | 单 app 模块 | 编译 > 60s 时再拆 |
| 12 | `java.time` | API 26+，无额外依赖 |

---

## 五、网络层

**拦截器链**：`ServerUrlInterceptor`（DataStore 读地址动态改 BaseUrl）→ `AuthInterceptor`
（附 JWT；401 清 Token + `AuthEventBus.emit(TokenExpired)`）→ `RetryInterceptor`（仅 IOException，
最多重试 2 次，退避 200ms×n）→ Logging（仅 debug）。

**统一响应**：`safeApiCall { }` 把 `ApiResponse<T>` 转 `Result<T>`，`code==0` 为成功，
IOException → `-1`，HttpException → 服务器错误，其它 → `-2`。

**超时**：通用连接 15s / 读 30s / 写 15s；AI 读 90s / 写 30s（上游慢，30s 不够）；
GitHub 更新检查连接 15s / 读 30s。

---

## 六、会话与本地数据

### 6.1 记录缓存语义

`pending_transactions` 是**已确认记录的本地缓存**：一行 = 服务端已经确认的那一笔。
所有入账路径（在线也一样）都先拿到服务端回执，再写这张表，因此它只有一个状态。

| 列 | 含义 |
|---|---|
| `client_id` | 幂等与撤销的唯一凭据 |
| `server_transaction_id` | 服务端那一笔的 id；**撤销时删的就是它** |
| `parse_log_id` | 该笔来自哪一次 AI 解析（服务端 `ai_parse_logs.id`）。**已废弃**：仍随 AI 解析落库，但客户端不再读取；null = 非 AI 路径或服务端未返回。列保留、不写 migration |
| `sync_status` / `retry_count` / `last_error` | **已废弃**：新写入恒为 `synced` / `0` / `null`，不再被读取。列保留、不写 migration |

`sync_status` 的唯一残留用途是**区分历史遗留行**：只有 `synced` 才当缓存；老版本写下的
`pending` / `failed` 行不参与任何判定（撤销遇到它们一律 fail-closed：两侧都不删 + 说明文案）。
那些行也不清表——清理要么写 migration（本工程禁止），要么在启动时做一次破坏性删除，
代价都大于收益，而它们从此无人读取。

**不存在「未同步」这个状态**：没有待上传队列、没有后台补传记账、没有重试、没有失败横幅。
服务端没确认的当场就告诉用户（§2.3），因此也没有「等一会儿就好了」的中间态。

### 6.2 登录 / 换号 / 换服务器的本地数据处置

`LocalDataOwnership` 三种意图，**4 张表的清单只有一处**
（`pending_transactions` / `categories` / `accounts` / `notification_records`）：

| 场景 | 意图 | 4 张表 | 附带动作 |
|---|---|---|---|
| 同号重登（Token 过期 / 登出后登回） | `SameAccountRelogin` | **一张都不动** | — |
| 换号 / 首次登录 / 旧版本无 userId | `SwitchingAccount` | 清空 | — |
| 切换服务器 | `SwitchingServer` | 清空（**同样 4 张**） | — |

**判定必须在 `saveSession()` 之前**（它会覆盖归属判据），处置也必须在之前
（否则 user B 的 session 盖在没清掉的 user A 数据上）。清空前先取消并等待在途通知任务、
清空评分窗口，再清表；新会话开始后恢复通知处理。换服务器路径直接处置
（`ServerConfig` 只在未登录态可达，没有有效会话）；登录路径只有四步：
「先问归属 → 发登录请求 → 处置 → 写 session」。

**归属判据是 `TokenManager.getLastKnownUserId()`，不能用 `getUserId()`**：
会话结束会清 `user_id`，而「Token 过期→重登」正是最需要保住本地数据的场景。
`last_known_user_id` **任何会话结束路径都不清除**——它不是 session 的一部分，
而是本地缓存的归属判据。

⚠️ **登出只结束会话，不删本地数据**：`last_known_user_id` 不是 session 的一部分，
任何会话结束路径都不清除它。换号防护靠 `accountId != incomingUserId` 的**比较**，
不靠「有没有旧 id」—— 用后者会退化成「登出→登回同号」也清本地数据。
登出会暂停通知处理（`CaptureSession.pause()` + 空评分窗口），登录成功后恢复；
未登录冷启动默认暂停，避免无 token 仍持续采集通知原文。

### 6.3 会话生命周期

`saveSession()` 在**同一个 `commit()`** 里原子写 token + userId + 用户信息 + `last_known_user_id`
并清 `session_end_reason`。`endSession(reason)` 是唯一结束入口：清 token + 用户信息，
保留 `last_known_user_id`。

| 调用方 | reason | 冷启动提示 |
|---|---|---|
| 带凭证的 401 | `TOKEN_EXPIRED` | 「登录已过期」 |
| 显式登出 | `SIGNED_OUT` | 不提示 |
| 未带凭证的 401（密码错） | `SIGNED_OUT` | 不提示 |

⚠️ 不要用「有 userId 但无 token」猜原因：主动登出也命中该条件。
`AuthInterceptor` 必须按本次请求是否带凭证区分 reason，否则输错一次密码，
下次冷启动就会看到「登录已过期」。

⚠️ **登出只删 `user_id/username/nickname` 三项**，不 `clear()` 整个 DataStore ——
那会连 `server_url` 一起删掉，登出后无法再登录。

---

## 七、数据模型

### 7.1 Room（7 张表）

`pending_transactions`（已确认记录的本地缓存）· `categories` / `accounts`（服务端派生缓存）·
`notification_records`（通知审计）· `category_rules`（分类学习）· `app_logs` ·
`capture_samples`（被拦内容本地留存）。
`notification_records` 有两条热路径复合索引（`package_name+content+received_at`、
`parsed_amount+status+received_at`）——该表只增不减（§12.1#3），无索引会让 DB 1s 去重与
跨渠道判重退化成全表扫描。Migration 显式列出（当前 5→11），禁 destructive fallback。
迁移链起点是 v5（仓库首个提交即 v5），写在 `AppDatabase` 注释里。
导出 schema 已入库（`app/schemas/`）：迁移历史的机器可读记录，也是将来写
`MigrationTestHelper` 迁移测试的必需输入。

### 7.2 敏感数据（`TokenManager`）

`jwt_token` / `user_id` / `username` / `nickname`（session）· `last_known_user_id`（**跨 session**）·
`session_end_reason`（跨 session，saveSession 成功后清除）。

### 7.3 DataStore（`UserPreferences`）

`server_url` · `theme_mode` · `notification_privacy` · `app_lock_enabled` ·
`hide_from_recents` · `quick_entry_enabled` · `dynamic_color_enabled`（默认关）·
`ai_parse_enabled`。迁移期保留旧 `user_id/username/nickname` 作只读 fallback。
用 `stateIn(Eagerly)` + `AtomicReference` 暴露热流，避开 Interceptor 同步路径的 `runBlocking`。

---

## 八、性能

冷启动 < 2s（`Application.onCreate` 不做 I/O）· 列表 `LazyColumn` + `key()` + `contentType` ·
分类/账户本地缓存。

## 九、安全

Token 加密存储 · 支持 HTTPS（自签证书走 NetworkSecurityConfig）· Release 禁 debug 日志 ·
R8 开启（保留 DTO/Entity/Retrofit 接口）· `allowBackup=false` · 权限按需申请、拒绝则降级不崩 ·
导出 Receiver 加 signature 权限 · `DownloadCompleteReceiver` 的防线是「manifest 签名权限 +
`pendingDownloads` 白名单 + 向 DownloadManager 反查 `STATUS_SUCCESSFUL`」（`BroadcastReceiver.getCallingPackage()`
是 hidden API，不可用） ·
`ExternalActionReceiver` 的静默入账校验 `Binder.getCallingUid()`，
**不得**弱化成 `checkSelfPermission`（那只查自己进程，等于没防护）。

---

## 十、错误处理

网络异常 → 「网络连接失败」+ 重试按钮 · 4xx → 跳登录 / 显示 message · 5xx → 重试 ·
本地 Room/DataStore 异常 → 降级 + 日志。UI：成功 = Toast/刷新；失败 = Snackbar + 重试；
破坏性操作 = 确认或撤销；空列表 = `EmptyState`。

**AI 降级链**：本地学习规则命中 → 不调 AI；否则 `POST /api/ai/parse`；
失败 → 提示「AI 暂不可用，请手动记账」。

---

## 十一、术语

| 术语 | 含义 |
|---|---|
| 入账（记一笔） | 让一笔收支成为事实：先服务端确认，再写本地缓存 |
| 记录缓存 | `pending_transactions`，只装服务端已确认的记录；`server_transaction_id` 供撤销使用 |
| 来源渠道 | 通知入账的三个平台入口：NLS / A11Y / SMS |
| 预筛 | 调 AI 之前「值不值得当账」的判定链 |
| 评分窗口 | 同金额的 AI 结果 10s 内择优，跨渠道同一笔只留最优 |
| 待审池 | AI 有结果但信息不完整，等用户确认 |
| 会话 / 上次已知用户 | token + 用户信息；`last_known_user_id` 跨 session 存活，是本地缓存归属判据 |
| 同号重登 / 换号 / 换服务器 | 三种本地数据处置意图 |
| 服务端派生缓存 | categories / accounts，服务端真相的本地副本 |

---

## 十二、已知缺口与技术债

### 12.1 用户可见

| # | 缺口 | 现状 |
|---|---|---|
| 1 | 跨服务器 `userId` 命名空间碰撞 | 归属已收进 `LocalOwnership`（server × account），**server 维度仍为空**，换服务器仍是「整表作废」。当前唯一还在丢数据的根因 |
| 2 | 撤销时服务端删除失败无自动重试 | 删除失败保留本地缓存行并提示去流水页手动删。撤销失败各分支都返回 `UndoOutcome` 由 receiver 播报（不静默，符合 [PRODUCT.md §五.5](PRODUCT.md)）；残余风险是播报可能被忽略、无自动重试 |
| 3 | `pending_transactions` / `notification_records` 只增不减 | 两张表都没有清理窗口。DB 体积随使用时长单调增长，将来要清必须先补清理时机。`notification_records` 的热路径查询已补复合索引（§7.1），所以增长只影响体积，不拖慢每条通知的判定 |

### 12.2 认知陷阱

- **不存在「未同步」这个状态**：服务端确认之前不落库，因此没有待上传队列、没有 `failed` 行、
  也没有逐行重试入口——不要为它们设计 UI 或补偿。
- 无网时记账**不会**成功（手工当场报错、通知自动降级待审池），任何地方都不要写成
  「稍后自动补传 / 联网后自动上传」。
- **「无网时通知必丢」是错的**：支付本身要网络，通知在支付后几秒到达，那时网络可用。
  会丢的是**解析失败 = AI 不可用/输出不可用**（服务端 `outcome=unavailable`：超时 / 上游 502·504 / 格式异常 5002）
  = **不确定**：不打扰用户（不进待审、不发通知），
  只计数 + warn + 服务端失败率可见，重试由服务端负责（§2.4）。
  不要因此重新引入「离线捕获缓冲 / 联网重放调度器」——那是为一个几乎不发生的场景建机制。
- `pending_transactions` 是缓存不是队列：`sync_status` / `retry_count` / `last_error`
  三列已废弃，只有 `synced` 参与判定（见 §6.1）。

### 12.3 测试基建

- **`testReleaseUnitTest` 有 2 个既有失败**（均为 `TransactionsPagingAppendTest`）。
  根因：`compose-ui-test-manifest` 只作 `debugImplementation`，其清单贡献的
  `ComponentActivity`（`exported="true"`）只进 debug 合并清单，release 清单里 0 处，
  `createComposeRule()` 在 release 变体下 Robolectric 起不来。**不修**：挪成 `implementation`
  等于往 release APK 塞一个谁都能拉起的空 activity。CI 只跑 `testDebugUnitTest`，
  覆盖率门禁用 `koverVerifyDebug`（聚合版 `koverVerify` 会把这 2 个拖进来）。
- **跨表事务回滚未覆盖**：测试走 `DirectRecordWriter`，只钉顺序与关联键；回滚要 Room 集成测试。
- **平台壳不可测**：receiver / service 的 `onReceive` 里 `Hilt_*` 会 `inject()`，
  而 Robolectric 给不出 `@HiltAndroidApp` 的 Application。根治要引入 `hilt-android-testing`
  （需单独立项）。因此 `ExternalActionReceiver` 的「权限被拒 / autoConfirm=false」两条分支靠 review 把守。
