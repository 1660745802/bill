# API 接口文档

> **Base URL**: `http(s)://<host>:3000/api`
> **认证**: 除 `/health`、`/api/auth/*`、`/api/config/notification-rules`、`/api/app/update` 外均需 `Authorization: Bearer <jwt>`
> **响应格式**: 统一 `{ code: 0, data: <T>, message: "" }`
> **路由**: 见 `server/src/routes/*.ts`。本文档逐条枚举全部 95 个端点；
> 若与 `scripts/gen-api-docs.ts` 输出不一致，**以脚本为准**（它递归读取 `routes/`）。

> ⚠️ **已废弃接口（deprecated，2026-10）**：`/api/budgets/*`、`/api/goals/*`、
> `/api/subscriptions/*`、`/api/memories/*`。
> **权威说明、判定依据与「表可否删」见 [FEATURES.md「功能现状」](../product/FEATURES.md)**（唯一真源，此处不再重复）。
> 注意：`ai_memories` / `asset_snapshots` **两张表不可删**（被主流程活跃读写，删了是故障）；
> `GET /api/stats/dashboard` 响应结构保持不变（`budget_progress` / `goals_top` /
> `subscriptions_overview` 字段保留、结构不变；它们按表实时计算，因表为空而当前为空（`budget_progress`/`goals_top` 是数组，`subscriptions_overview` 是对象）），保证已发布客户端解析不受影响。

---

## 0. 通用规则

### 0.1 响应包装
```json
// 成功
{ "code": 0, "data": {...}, "message": "" }

// 错误
{ "code": 1001, "data": null, "message": "未提供认证令牌" }
```

### 0.2 HTTP 状态码

| Status | 含义 |
|--------|------|
| 200 | 成功（看 body.code） |
| 400 | 参数错误 |
| 401 | 未认证 / Token 过期 / 已撤销 |
| 403 | 权限不足（需 admin） |
| 404 | 资源不存在 |
| 429 | 限流 |
| 502/504 | AI 服务异常 |

### 0.3 业务错误码

| 范围 | 含义 |
|------|------|
| 0 | 成功 |
| 1xxx | 认证/授权 |
| 2xxx | 参数校验 |
| 3xxx | 业务逻辑 |
| 4xxx | 外部依赖 |
| 5xxx | AI 相关 |

| Code | 含义 |
|------|------|
| 1001 | 未提供 Token |
| 1002 | Token 无效/过期/已撤销 |
| 1003 | 权限不足 |
| 1004 | 用户名或密码错误 |
| 1005 | 账号已禁用 |
| 1006 | Token 已被撤销（改密/重置） |
| 1007 | 当前密码错误 |
| 2000 | 参数校验失败 |
| 2001 | 邀请码无效/过期/用完 **或** 手填余额时账户校验失败（不存在/不属于你/已停用）。两个域共用一个码是历史遗留（快照路径一直用它）；若客户端要特判邀请错误，需先判 HTTP 400 + message 或拆分新码（未做） |
| 2002 | 用户名已存在 |
| 2003 | 业务校验失败 |
| 3001 | 唯一约束冲突 |
| 3002 | 资源不存在 |
| 3003 | 不能操作自己 |
| 5001 | AI 解析失败 |
| 5002 | AI 响应格式异常 |
| 5003 | AI 问答失败 |

**参数校验失败（`2000`）的响应形状**：

```json
{
  "code": 2000,
  "data": null,
  "message": "金额：不能小于 1",
  "fields": [{ "path": "amount", "message": "不能小于 1" }]
}
```

- `message` 是**可直接展示的中文**，把「哪个字段 + 为什么」拼成一句（旧实现只透传 zod 首条原文，
  用户看到的常常是英文 `Required`）；真源 `server/src/lib/validate.ts` 的 `zodMessage()`。
- `fields` 是同一错误的字段级明细（最多 5 条，可空数组），供前端定位到输入框；
  schema 作者自己写了中文 `message` 时原样优先。

**AI 失败（5001/5002/5003）的响应形状**：除 `code/message` 外附加 `failure_code`
（`lib/ai-failure.ts` 的枚举，与落库的 `ai_parse_logs.failure_code` 同一套）与 `fallback`；
`/ai/chat` 另给 `retryable`。`message` 一律是用户可读中文（`aiUserMessage()`），
**不要把原始 `err.message` 交给用户**（会泄漏 `fetch failed`/上游状态码等内部细节）。

**框架级错误出口**（`server/src/app.ts`，不在路由里手工返回）：
- 全局 `setErrorHandler` 统一回 `{ code: <HTTP 状态码>, data: null, message }`——
  即 **`code` 等于 HTTP 状态码**。例：body JSON 解析失败 / 超限 / CORS 拒绝回 `400 / code:400`，
  未捕获异常回 `500 / code:500`（message 固定为「服务器内部错误」，不泄漏堆栈）。
- `setNotFoundHandler`：`/api/*` 路径不存在 → `404 / code:4004`（前端静态资源走 SPA fallback，不适用）。
- APK 下载路由特例：文件名/路径非法 → `400 / code:4000`；文件不存在 → `404 / code:4004`。

### 0.4 字段约定

| 项 | 约定 |
|----|------|
| 金额单位 | **整数（分）**，¥32.50 → 3200 |
| 日期 | `YYYY-MM-DD` |
| 时间 | `HH:mm` |
| 时间戳 | `datetime('now')` 字符串或 ISO8601 |
| 列表响应 | `{ items: [...], total, page, page_size }` |
| 分页 | `page`（从1）、`page_size`（默认20，最大100） |
| 幂等 | `POST /transactions` 用 `client_id` |

---

## 1. 认证 `/api/auth/*` & `/api/settings`

### POST `/api/auth/register`
无需认证。**限流：5/分钟**。密码为 6–50 个字符，且 UTF-8 编码不超过 72 字节。
```json
// Request
{ "username": "zhangsan", "password": "12345678", "invite_code": "ABC12345", "nickname": "张三" }
// Response 200
{ "code": 0, "data": { "token": "eyJ...", "user": { "id": 1, "username": "zhangsan", "nickname": "张三", "role": "user" } }, "message": "" }
```

### POST `/api/auth/login`
无需认证。**限流：5/分钟**。
```json
{ "username": "zhangsan", "password": "12345678" }
```
成功返回 `{ token, user }`；密码错误返回 1004；账号禁用 1005。

### GET `/api/auth/me`
返回 `{ user: {...} }`。

### PUT `/api/auth/password`
```json
{ "old_password": "...", "new_password": "newpass123" }
// Response
{ "code": 0, "data": { "token": "<新 token>" }, "message": "密码修改成功" }
```
新密码为 6–50 个字符，且 UTF-8 编码不超过 72 字节。改密成功后**自动撤销该用户所有现存 token**（`users.token_version` 自增），并**为当前设备换发新 token**（客户端应立即写入 localStorage）；其他设备需重新登录。

### GET `/api/settings`
返回合并后的设置（用户覆盖 > 全局）。普通用户**看不到 AI Key**。

### PUT `/api/settings`
白名单字段：`default_account_id` / `theme` / `ai_model`（覆盖全局模型）。

---

## 2. 交易 `/api/transactions/*`

### POST `/api/transactions`
**批量 + 幂等**。items 单条通用契约见 [ARCHITECTURE.md §2.4](ARCHITECTURE.md)。
```json
{ "items": [
  { "client_id": "uuid", "client_type": "web", "source": "ai",
    "type": "expense", "amount": 3200, "category_id": 1, "account_id": 1,
    "description": "午饭", "date": "2026-07-02", "time": "12:30",
    "tags": ["工作日"], "ai_raw_input": "午饭32" }
] }
// Response
{ "code": 0, "data": { "created": [...], "duplicates": [...] }, "message": "" }
```
幂等：同 `user_id + client_id` 不入库，挪到 `duplicates`。批量上限 **200** 条/请求（CSV 导入按 100 条分片提交）。

### GET `/api/transactions`
支持 `page` / `page_size` / `start_date` / `end_date` / `type` / `category_id` / `account_id` / `keyword` / `tag`。
`category_id=0` 表示筛选未分类交易（`category_id IS NULL`）。

- `keyword` 是**字面包含**匹配：`%` / `_` / `\` 会被转义，搜「100%」不会命中所有含「100」的备注。
- 排序为 `date DESC, created_at DESC, id DESC`。`created_at` 只到秒，自动入账/批量导入常同秒多条，
  无 `id` 兵底时翻页会漏行或重复。回收站列表同理（`deleted_at DESC, id DESC`）。

### GET `/api/transactions/:id`
单条详情。

### PUT `/api/transactions/:id`
部分字段更新。

### DELETE `/api/transactions/:id`
软删除（设 `deleted_at`），可恢复。

### GET `/api/transactions/trash`
已软删除列表。

### POST `/api/transactions/:id/restore`
恢复软删除记录。

### DELETE `/api/transactions/:id/permanent`
永久物理删除。

### GET `/api/transactions/tags`
返回当前用户所有用过的标签（去重）。`{ items: ["旅行", "报销"] }`

---

## 3. AI `/api/ai/*` & `/api/memories/*`

### POST `/api/ai/parse`
**限流：20/分钟**。用户输入 `<user_input>` 包裹后送 LLM。**完整契约（8 种响应形态、
入参/出参扩展、跨端约定）见 本文件附录 C §1/§5/§6**；此处只列要点：
```jsonc
// Request（只有 input 必填；其余可选，不传时行为与旧版完全一致）
{ "input": "午饭32",
  "channel": "nls",                                  // nls | sms | a11y | manual
  "source": { "package_name": "com.tencent.mm", "source_name": "微信支付" },
  "title": "...", "body": "...",
  "received_at": "2026-10-12T23:40:00+08:00",        // 必须带时区偏移
  "hints": { "amount_cents": 3200, "merchant": "美团" } }
// Response 成功（items 元素在原有键之外**追加**机械推导字段）
{ "code": 0, "data": { "items": [{
    "type": "expense", "amount": 3200, "category_id": 1, "category_name": "餐饮",
    "category_icon": "🍜", "description": "午饭", "date": "2026-07-02",
    "account_id": null, "account_name": "", "target_account_id": null, "target_account_name": "",
    // —— 追加（不进 prompt、不写账本，客户端做本地校验用）——
    "merchant": null, "order_no": null, "card_tail": null,
    "balance_after_cents": null, "balance_text": null, "time": null,
    "confidence": "high", "confidence_reasons": ["quick","category_exact","amount_unit"],
    "needs_review": false }],
  "raw_input": "...", "parse_log_id": 123, "source": "quick", "hints_conflict": false },
  "message": "" }
// 失败 fallback
{ "code": 5001, "data": null, "message": "AI 无法解析...", "fallback": "manual",
  "raw_input": "...", "parse_log_id": 123 }   // ⚠️ 失败态在**顶层**，成功态在 data 里
```
- `source`：`quick`（正则快捷）/`ai`（模型）/`prefilter`（入站预筛挡下，**无 parse_log_id**）/
  `postfilter`（出站判为噪声，**无 parse_log_id**）。
- `confidence` 是**枚举** `high|medium|low`（服务端派生，非模型自评）；**待审判据请用 `needs_review`**，
  不要自己对 `confidence` 设阈值。
- `balance_after_cents` 仅是提示，**服务端不会用它改余额**。

### POST `/api/ai/filter-report`
**限流：20/分钟**。客户端上报「发请求前拦掉了什么」（按窗口聚合计数），供 admin 侧与服务端口径对照。
```jsonc
{ "window_start": "2026-10-12 00:00:00", "window_end": "2026-10-12 23:59:59",
  "client_version": "1.4.0", "channel": "nls",
  "counts": [{ "rule_id": "precheck.coupon_facevalue", "count": 3 },
             { "rule_id": "client_only.SELF_NOTIFICATION", "count": 9 }],
  "totals": { "notifications": 100, "blocked": 53 } }
// Response
{ "code": 0, "data": { "accepted": 2, "unknown_precheck_ids": [] }, "message": "" }
```
- `rule_id` 只允许 `precheck.*`（命中服务端下发的判据，**可比**）或 `client_only.*`
  （客户端独有判据，**服务端无对应**）；第三个前缀 → 400。
- **幂等 = 覆盖**：同 (user, client_version, channel, 窗口, rule_id) 重复上报改写而非累加。
- 无时区的窗口串按**北京时间**解释，存储与去重统一为 **UTC**；`2026-10-12T00:00:00+08:00`
  与 `2026-10-12 00:00:00` 是同一个键。
- 新表 `client_filter_stats` / `client_filter_totals`（migration021），详见
  本文件附录 C §4。

### POST `/api/ai/chat`
```json
{ "message": "这个月花了多少？", "session_id": "abc-123-or-null" }
// Response
{ "code": 0, "data": { "message": "本月总支出 ¥3,280...", "session_id": "abc-123" }, "message": "" }
```

- **用户这条提问在调模型之前就落库**：AI 失败时只缺 assistant 那条回复，问题不会跟着丢。
- 失败响应：`{ code: 5003, data: null, message, failure_code, retryable }`；HTTP `504`（本地超时，30s）
  或 `502`（其余上游失败）。`message` 是**可直接展示的中文**（文案真源 `server/src/lib/ai-failure.ts` 的
  `aiUserMessage()`），原始错误只进 `app_logs`。`retryable` 复用 parse 的重试判据（`isRetryableFailure`）。

### GET `/api/ai/sessions`
返回对话列表。

### DELETE `/api/ai/sessions/:id`
删除整个会话。

### `/api/memories/*`（AI 全局记忆）
| Method | Path | 说明 |
|--------|------|------|
| GET | `/api/memories` | 当前用户所有 memory |
| POST | `/api/memories` | 新增（`source` 恒为 `manual`） |
| PUT | `/api/memories/:id` | 更新内容/启用状态 |
| DELETE | `/api/memories/:id` | 删除 |

**注入约束**：LLM prompt 只取 `source='manual'`，排除 `ai_suggested`；后者没有任何写入方。

---

## 4. 分类 `/api/categories/*` & 账户 `/api/accounts/*`

### `/api/categories`
| Method | 说明 |
|--------|------|
| GET | 列出当前用户分类，可 `?type=expense&include_inactive=1` |
| POST | 创建 `{ name, type, icon, sort_order }` |
| PUT | 更新（部分字段；改 `parent_id` 返回 400 `2003`，原值回传则忽略） |
| DELETE | 停用（`is_active=0`，不真删） |

### `/api/accounts`
| Method | 说明 |
|--------|------|
| GET | 列出账户，含 `current_balance`（= `accounts.balance`，权威余额）。`?include_inactive=1` 连已删除的一起返回 |
| POST | 创建账户。支持 `asset_type`（**直接建对类型**，不必建完再去资产页改一次）；`initial_balance` 可负 |
| PUT | 更新；**支持 `current_balance`**（推荐）—— 语义为**覆盖**余额并刷新基准线 |
| DELETE | **删除账户**（软删，可还原）。连带清掉该账户的余额快照与持仓 |
| POST `/api/accounts/:id/restore` | 还原误删的账户 |

> `PUT /api/accounts/:id` 是**请求级原子**的：改余额（会同时写一行快照凭证）与改其它字段
> 在同一个事务里。任一步失败则整单不生效——例如同一请求里既改 `current_balance`
> 又把 `name` 改成已存在的名字，余额**不会**被写进去。
>
> 失败响应与 `POST /api/accounts` 统一：

| 场景 | HTTP | `code` | `message` |
|---|---|---|---|
| 账户不存在 / 不属于当前用户 | 404 | 3002 | `账户不存在` |
| **账户已停用**（`is_active=0`）且请求要改余额 | 400 | 2001 | `账户 N 已停用，不能修改余额` |
| 没有任何可更新字段 | 400 | 2000 | `没有需要更新的字段` |
| `name` 与该用户已有账户重名 | 400 | 3001 | `账户名称已存在` |

> **停用账户不可写余额**：`current_balance` / `initial_balance` 会被拒，
> 但**仍可改它的其它字段**（改名、排序等）。停用账户要写余额，须先
> `POST /api/accounts/:id/restore` 还原；也允许在**同一个请求**里
> `{ is_active: 1, current_balance: X }` 一次完成（判据是「请求结束后是否活跃」，
> 而不是库里旧值）。理由：停用账户不在任何读模型里（`is_active=1` 才进），
> 写余额等于写进一个不被读的地方。

> 账户重名返回 `400 / code 3001`，不会发生半写。

`account.type`（付款渠道，历史字段）：`cash | wechat | alipay | bank | credit | other`
`account.asset_type`（**账户种类**，UI 按它分组、决定要不要出现「投资」页）：
`liquid | savings | investment | credit | loan | property | other`

**删除账户时流水会保留**（`transactions` 上有到 `accounts` 的真实外键，
且流水是账本事实不是账户的附属品），只是不再计入该账户余额。
`DELETE` 的响应 `data.transactions` 会告诉你有多少笔账单受影响。

**理财账户的 `current_balance` 语义是「现金」**，不是账户总价值——
总价值 = 现金 + 持仓市值，持仓市值由 `/api/investments` 单独给出。

---

## 5. 统计 `/api/stats/*`

### GET `/api/stats/summary?year=2026&month=7`
返回 `{ expense, income, balance, expense_count, income_count, prev_expense, prev_income, expense_change, income_change }`。`change` 为环比百分比（整数，可能为 null）。

### GET `/api/stats/by-category?year=2026&month=7&type=expense`
`{ items: [{ id, name, icon, total, count, percent }], total, year, month, type }`

未分类交易归入虚拟分类 `{ id: 0, name: "未分类" }`，`percent` 分母是该月该类型的全部交易。

### GET `/api/stats/trend?year=2026&month=7&period=daily&type=expense`
- `period=daily`：补全当月所有日期（无数据 total=0）
- `period=monthly`：最近 12 个月

### GET `/api/stats/dashboard`
聚合首页仪表盘：本月收支 + 净资产 + 趋势 + 分类饼图 + 预算进度 + 异常提醒。

**净资产口径**（与 `/api/assets/portfolio` 同一个读模型、逐分相同，见 `lib/portfolio.ts`）：
- `net_worth.total` = Σ 账户总价值 = Σ(现金 + 持仓市值)。行情缺失的账户只计入已知的现金 → 这是**下界**
- `net_worth.netWorthComplete`：`false` 时 `total` 是下界，UI 必须显示「≥¥X」而不是当精确值
- `net_worth.unpricedAccounts`：因行情缺失无法估值的账户数
- `net_worth.accounts[]` = `{ id, name, icon, asset_type, cash, value }`
  - `cash` = 现金；`value` = 总价值（现金 + 持仓市值），行情缺失为 `null`
  - **净资产用的是 `value`，不是 `cash`**——挂了持仓的账户两者差一整块持仓市值

> 本响应不含 `total_assets` / `total_liabilities` / `asset_breakdown`。
> 资产/负债拆分与构成请用 `GET /api/assets/portfolio` 的 `liability` / `assetComposition`。

### POST `/api/stats/analysis`
```json
// Request
{ "type": "overview | spending | forecast" }
// Response
{ "code": 0, "data": {
    "type": "overview",
    "analysis": "AI 生成的报告…",
    "data_summary": {
      "months": [{ "month": "2026-10", "expense": 0, "income": 0 }],
      "categories": [{ "name": "…", "icon": "…", "total": 0 }],
      "net_worth": 0,
      "net_worth_complete": true,
      "unpriced_accounts": 0
    },
    "generated_at": "…"
}, "message": "" }
```
服务端**单条 `GROUP BY substr(date,1,7)`** 取多个月数据。

**`net_worth` 是总价值**（现金 + 持仓市值），与 `GET /api/assets/portfolio`
逐分相同，并作为事实写入 AI 分析提示词。

行情缺失的账户只计入现金 → `net_worth` 可能是**下界**，必须配
`net_worth_complete` / `unpriced_accounts` 读。提示词里也带这个约束：
不完整时写「净资产: ≥¥X」，而不是把下界说成精确值。

---

## 6. 预算 `/api/budgets/*`

| Method | Path | 说明 |
|--------|------|------|
| GET | `/api/budgets?year=2026&month=7` | 列表 + `spent` + `percent` + `status`（`normal/warning/exceeded`） |
| POST | `/api/budgets` | 创建（`category_id=0` = 总预算） |
| PUT | `/api/budgets/:id` | 更新 |
| DELETE | `/api/budgets/:id` | 删除 |

---

## 7. 导入导出 `/api/import/*` `/api/export/*`

### POST `/api/import/csv`
```json
{ "content": "CSV文件全部文本...", "source": "wechat | alipay" }
// Response
{ "code": 0, "data": {
    "parsed": [{
      "type": "expense", "amount": 3250, "description": "外卖订单",
      "date": "2026-09-20", "source_detail": "微信-美团",
      "category_id": 12, "category_name": "餐饮", "category_icon": "🍜",
      "category_auto": true,   // true = 由商户关键词规则自动预填，用户可在预览中改
      "duplicate": false       // true = 与已有记录（同 user+type+amount+date+description）重复
    }],
    "total": 250, "skipped": 0, "errors": 1, "duplicates": 3
  }, "message": "" }
```
**只解析不直接入库**，前端预览确认后组装 items 调 `POST /api/transactions`（建议 100 条/批）。
- 分类按商户关键词预填（如「美团→餐饮」「滴滴→交通」），命中不了则归入「其他」；用户删除对应分类时自动回退到「其他」。
- 支付宝 CSV 的未付款、等待付款、交易关闭、交易取消、支付失败等状态不计入预览；无状态列的旧格式照常解析。
- 重复检测同时对比**已有记录**与**同一批次内部**；回收站（已软删除）中的记录不计入重复。

### GET `/api/export/json`
返回 JSON 文件下载（Content-Disposition: attachment）。含 transactions + categories + accounts + budgets。

### GET `/api/export/csv?start_date=&end_date=`
返回 CSV（UTF-8 BOM，Excel 兼容）。列：日期,类型,金额(元),分类,账户,描述。

---

## 8. 资产 `/api/assets/*`（财务工作台）

### GET `/api/assets/overview`
返回 `{ accounts: [...] }`。**单条聚合 SQL**（已修 N+1）。

**只提供账户元数据 + 每账户现金余额**（`balance` = `accounts.balance`），
不含任何净资产口径的字段。

> 本响应不含 `total_assets` / `total_liabilities` / `net_worth` / `by_type`。
> 净资产、负债与构成以 `GET /api/assets/portfolio` 为准。
>
> **净资产 / 负债 / 构成只有一个真源：`GET /api/assets/portfolio`。**
> 前端仪表读数一律以 `/api/assets/portfolio` 为准。

### GET `/api/assets/portfolio` — 工作台读模型（净资产口径的**权威来源**）
返回 `{ netWorth, netWorthComplete, unpricedAccounts, hasReadings, assetComposition,
liability, investment, curve, accounts, empty, lastUpdated, change, previousNetWorth, ... }`（camelCase）。

| 字段 | 含义 |
|------|------|
| `netWorth` | Σ(各账户总价值)，总价值 = 持仓市值 + 现金。行情缺失的账户只计现金 → 这是**下界** |
| `netWorthComplete` / `unpricedAccounts` | false = 有 N 个账户算不出总额，UI 显示 `≥¥X` |
| `hasReadings` | 有没有余额读数（017 判据）：任一活跃账户**有快照行**、**余额非 0**、**或持仓能估值**；三者都不满足才算「没有读数」 |
| `empty` | 旧字段：有没有写过 `asset_snapshots` 行。**不等于**「没有余额读数」 |
| `assetComposition` | `{ state, total, rows: [{ type, value, percent }] }`。按 `asset_type` 用账户总价值分组；`percent` 分母 = **正资产合计**（**负债账户不进构成条**，见 UI-DESIGN §6.8 规则 7，负债由 `liability` 单列）；`state ∈ ok \| no_readings \| no_positive_assets`，不变式 `rows.length > 0 ⟺ state === 'ok'`。⚠️ **例外**：现金为负但总价值为正的账户会**同时**进构成条与 `liability`（构成按 `value > 0` 判、负债按 `cash < 0` 判），故 `total − liability.total ≠ netWorth`，别当恒等式 |
| `liability` | `{ total, accountCount }`，负余额账户合计（**负数**）。判据是 **`cash < 0`**（与构成条的 `value > 0` 不同，见上一行的例外） |
| `previousNetWorth` / `change` / `changeRate` | 上一次「全员账户都覆盖过」的读数与日变动。**口径与 `netWorth` 完全一致**（未定价账户计现金）；找不到全量覆盖日时三者皆 `null`。**当前 web 端无消费者**，留给其他端 |

### PUT `/api/assets/snapshots`
手填余额（覆盖 + 推进基线 + upsert 快照行），可带 `date` 补录。
余额与快照凭证由同一个事务写入；整个请求也包在事务里，
所以“改余额的同时改其它字段而后者失败”时不会留下半改的数据。

停用账户（`is_active=0`）同样被拒（与 `PUT /api/accounts/:id` 口径一致）：
400 / `code 2001` / `账户 N 已停用，不能修改余额`。

### PUT `/api/assets/accounts/:id`
更新账户资产属性：`asset_type` / `currency` / `credit_limit` / `billing_day` / `due_day` / `note`。

---

## 8.1 投资持仓 `/api/investments/*`

| Method | Path | 说明 |
|--------|------|------|
| GET | `/api/investments` | 持仓列表 + 逐条估值。含 `quote.status`（行情状态）与 `quote.schedule`（为什么没自动更新） |
| POST | `/api/investments` | 新增/复活持仓 `{ account_id, code, name?, kind?, quantity, note? }`。**加完立刻取价** |
| PATCH | `/api/investments/:id` | 改股数 / 名称 / 备注 |
| DELETE | `/api/investments/:id` | 软删（可重新加回，唯一约束不看 `is_active`） |
| POST | `/api/investments/quotes/refresh` | **手动刷新行情**（见下） |

`code` 一律后端 normalize：`518880` / `sh518880` / `518880.SH` 都归一成 `sh518880`。
行情缺失时 `marketValue = null`（**不是 0**），UI 显示 `—`。

### POST `/api/investments/quotes/refresh`

手动刷新的端点**绕过交易时段门禁**（用户明确要求就去取），并**逐个代码回报结果**，
而不是像定时任务那样静默跳过。汇率顺带取（主源腾讯 → ECB 兜底）。

```jsonc
{ "code": 0, "data": {
    "total": 2, "fetched": 1,
    "schedule": { "fetch": true, "reason": "A股盘中" },   // 按该用户**实际持仓**的市场算
    "at": "2026-10-11 10:00:00",
    "network": true,                                        // false = 这一轮没拿到任何可解析行情
    "results": [{ "code": "sh518880", "ok": true, "price": 8.617, "quoteDate": "2026-10-09" }],
    "missing": [{ "code": "hk0100", "reason": "腾讯不认这个代码（hk0100），检查是不是多/少了字符" }],
    "fx": { "HKD": 0.8525 }, "fxSource": "tencent"         // 来源可为 tencent | ecb | mixed | none
  },
  "message": "1 个已更新，1 个取不到价"
}
```

- 没有持仓时：`total: 0` + `message: "没有活跃持仓，无需刷新行情"`
- `network: false` 时：`results: []`、`fx: {}`、`fxSource: "none"`、`message: "行情接口连不上，稍后再试"`
- `quoteDate` 是**行情自带**的日期，不是刷新时刻（非交易日不会伪装成“今天”）

> **Deferred（已知，本轮不改）**：`network: false` 仍不区分「接口连不上」「限流」「一个代码都不认」，
> 三者都回同一句 `行情接口连不上，稍后再试` —— 这是**既有 message**，按约束不动。
> 服务端已经能分辨（`QuoteFetchError.kind` → `quote-acquisition` 的 `degraded.code`，
> 并已写进 `app_logs`），把分类换算成用户可见的差异文案属于契约变更，另排。

---

## 9. 目标 `/api/goals/*`

| Method | Path | 说明 |
|--------|------|------|
| GET | `/api/goals` | 目标列表 |
| POST | `/api/goals` | 创建 `{ name, type, target_amount, deadline, priority, linked_account_id, monthly_contribution }` |
| PUT | `/api/goals/:id` | 更新 |
| DELETE | `/api/goals/:id` | 删除 |
| POST | `/api/goals/:id/progress` | 记录进度 `{ amount, snapshot_date }` |
| GET | `/api/goals/:id/progress` | 进度历史 |

`type`: `saving | debt_payoff | investment | custom`
`status`: `active | completed | paused | abandoned`

---

## 10. 订阅 `/api/subscriptions/*`

| Method | Path | 说明 |
|--------|------|------|
| GET | `/api/subscriptions?status=active` | 列表 + 月/年总费用 |
| POST | `/api/subscriptions` | 创建 `{ name, amount, cycle, category_id, account_id, start_date, next_payment_date, reminder_days, auto_record }` |
| PUT | `/api/subscriptions/:id` | 更新 |
| DELETE | `/api/subscriptions/:id` | 删除 |
| POST | `/api/subscriptions/:id/cancel` | 取消订阅（`status=cancelled`） |
| POST | `/api/subscriptions/:id/renew` | 恢复订阅 |

`cycle`: `monthly | quarterly | yearly`

`next_payment_date` 从 `start_date` 起按 `cycle` 推进，取**第一个晚于今天的**日期。
日号**钳位到目标月最后一天**（`monthOffsetFrom`）：`2026-01-31` +1 月 → `2026-02-28`
（闰年 `2024-01-31` → `2024-02-29`），**不会**溢出成 3 月初，也不会逐月漂移。
钳位是 clamp-and-keep（月末不回弹到原始日）——与主流计费系统一致。

`start_date` 的格式对但取值非法（如 `2026-13-01`、`2026-02-30`）会被拒在格式校验之外，
不进入 `next_payment_date`。

> `auto_record: true` 且 `account_id` 指向**停用账户**的订阅到期时会被跳过
> （不记账、不改余额、**不推进** `next_payment_date`，并打 warn 日志）；
> 还原账户后下个周期补记恰好一期。见 `DATA.md` §12。

---

## 11. 通知规则 `/api/config/notification-rules` `/api/admin/notification-rules/*`

### GET `/api/config/notification-rules`
**无需认证**。客户端启动时/定时拉取。支持 ETag/304 缓存。
```
GET /api/config/notification-rules
If-None-Match: "ab12…"
```
返回 `{ version, content_hash, updated_at, rules: { nls, a11y, sms, source_mapping, processor, prefilter_policy, precheck } }`。
- **`ETag = "<content_hash>"`**（不再绑手填的 `version`）：内容真源是仓库文件
  `server/config/rules.json`，启动时校验并发布，规则内容或代码判决据（`precheck` 由
  `ai/verify.ts` 派生注入）变化都会换 hash → 客户端凭 304 自动重拉。详见
  [ARCHITECTURE.md §3.7](ARCHITECTURE.md) 与 本文件附录 C §3/§9。
- `rules.precheck`：服务端预筛判据（`rule_id = precheck. + 服务端 reason`，可被客户端在**发请求前**
  复现）；`testcases` **不在下发 payload 内**。

### POST `/api/admin/notification-rules`
**需要 admin**。创建新版本规则。

### GET `/api/admin/notification-rules`
**需要 admin**。列出所有版本。

### PUT `/api/admin/notification-rules/:id/activate`
**需要 admin**。激活指定版本（自动停用其他）。

---

## 12. 管理员 `/api/admin/*` & `/api/settings`

| Method | Path | 说明 |
|--------|------|------|
| POST | `/api/admin/invite-codes` | 生成 `{ max_uses, expires_at }` |
| GET | `/api/admin/invite-codes` | 列出所有邀请码 |
| DELETE | `/api/admin/invite-codes/:id` | 作废（max_uses = used_count） |
| GET | `/api/admin/users` | 用户列表（**不返回**交易金额） |
| PUT | `/api/admin/users/:id` | 启用/禁用 `{ is_active: 0 }` |
| GET | `/api/admin/users/:id/stats` | 单用户统计（笔数/总额） |
| GET | `/api/admin/users/:id/transactions` | 单用户交易明细（管理员可在管理面板查看，运维排障用途，**访问写审计日志**） |
| PUT | `/api/admin/users/:id/reset-password` | 重置密码（同时撤销该用户所有 token） |
| DELETE | `/api/admin/users/:id` | 删除用户（**硬删 + 撤销该用户所有 token**） |
| GET | `/api/admin/settings` | 全局设置（Key 脱敏） |
| PUT | `/api/admin/settings` | 更新白名单全局设置 |
| GET | `/api/admin/ai-parse-stats` | AI 解析总览 ＋ **失败可观测块**（`overview.unavailable_rate` / `by_failure_code` / `by_channel` / `retried_count`·`retry_rescued`；**「判非账」不计失败**）＋ **`prefilter` 服务端预筛块**（挡下总数/入站/出站/日均/判定耗时/按 reason 分档） |
| GET | `/api/admin/ai-parse-logs` | 解析日志分页（**返回用户原始输入 `raw_input`**，访问写审计日志） |
| GET | `/api/admin/ai-parse-logs/:id` | 单条日志（含 `raw_input` 原文，访问写审计日志） |
| GET | `/api/admin/logs` | 应用日志分页 |
| GET | `/api/admin/filter-stats` | 客户端拦截计数 vs 服务端**入站** reason 对照（`?days=30`；不含用户内容；**不返回误杀率**——那要靠语料判定） |
| GET | `/api/admin/unparsed` | 「不确定」集中裁决面 **P1 只读**（design `docs/ARCHITECTURE.md §3.9`）：列出 `failure_code ∈ unavailable` 的解析失败（**排除入参类**）；默认**脱敏**（只给 `text_preview` 首 60 字 + `raw_input_len`），`include_raw=1` 才给全文并**写审计**；`summary` 按 `failure_code`/`channel`；`?triage=` 可按当前态裁决过滤（候选池）。⚠️ 只读、不写账 |
| POST | `/api/admin/unparsed/:id/triage` | 「不确定」**P2 人工裁决**：`{action: mark_bill\|mark_not_bill\|mark_rule_missing, reason}` → 写 `admin_unparsed_triage`（migration 023）。**幂等**（同 log+admin+action 重复不新增）；同 log 不同 action 允许、当前态取最新。**绝不写账、绝不改 `ai_parse_logs`**；产品决策：`mark_bill` 不回推客户端 |

> 隐私口径：**用户之间完全隔离**。管理员默认只在管理面板做用户/系统管理；
> 跨用户查看流水明细与解析原文属**排障用途**，服务端会写审计日志
> （`app_logs`，`level=warn`，记录操作者 admin id 与目标 user_id / log id）。
> 详见 [FEATURES.md「定位与原则」](../product/FEATURES.md)、[ARCHITECTURE.md §5.3](ARCHITECTURE.md)。

---

## 13. 应用更新 `/api/app/update` `/api/admin/updates`（Android APK 自托管分发）

### GET `/api/app/update`
**无需认证**（Android 启动时检查更新）。查询参数 `versionCode`（当前版本）。
返回是否有新版本、下载地址、是否强制更新。服务端无激活版本时返回 `has_update=false`，
客户端回落到 GitHub Release。

### POST `/api/admin/updates`
**需要 admin**。multipart 上传 APK（`apk_file`）+ 版本信息，上传后即激活（旧版本自动失活）。

### GET `/api/admin/updates`
**需要 admin**。历史版本列表（分页，`page` / `page_size`，每页默认 20 最大 100）。

---

## 14. 健康检查

### GET `/health`
无需认证。仅探活，不检查 DB / AI 可达性。
```json
{ "status": "ok" }
```

---

## 附录 A：模块-端点索引

与 `scripts/gen-api-docs.ts` 的输出**逐条对齐**（17 个模块 / 95 个端点）。

| 模块 | 端点数 | 关键端点 |
|------|--------|---------|
| auth | 4 | register, login, me, password |
| transaction | 9 | CRUD + trash + tags + permanent |
| account | 5 | CRUD + restore |
| category | 4 | CRUD |
| assets | 4 | overview, **portfolio**, snapshots, accounts |
| investments | 5 | 持仓 CRUD + quotes/refresh |
| stats | 5 | summary, by-category, trend, dashboard, analysis |
| ai | 6 | parse, chat, sessions, **filter-report**, **capture-report** |
| memory | 4 | CRUD |
| budget | 4 | CRUD |
| goals | 6 | CRUD + progress |
| subscription | 6 | CRUD + cancel, renew |
| import | 1 | CSV 预览 |
| export | 2 | JSON, CSV |
| admin | 23 | invites / users / settings / ai-stats / logs / **filter-stats** / **unparsed** / **unparsed-triage** / **capture-samples** / **filter-samples** |
| app-update | 3 | update, updates |
| notification-rules | 4 | config + admin |

> `/health` 直接注册在 `routes/index.ts`，不在 95 个端点内。
> 上表若与 `gen-api-docs.ts` 输出不一致，**以脚本为准**（它直接读 `routes/*.ts`）。

## 附录 B：自动生成脚本

`scripts/gen-api-docs.ts` 从 `routes/*.ts` 解析 `app.get/post/put/delete` 调用生成端点表。
在**仓库根目录**运行：`npx tsx scripts/gen-api-docs.ts`。CI 可选运行。

---

## 附录 C：跨端解析契约（服务端 ⇄ Android）

> 与 Android 客户端共享的接口契约。**内部小节编号沿用 §0–§11**（本附录里出现的 `§N` 均指本附录内的小节，
> 与 API.md 正文的章节号无关）。与 Android 侧共享的是本附录的**导出件**，放在两边约定的共享目录
> （开发阶段临时件，专项结束后删除，不进仓库）。

> 双边共享，**改契约先改这里**。实现真源（服务端）：`routes/ai.ts`、`ai/prompts.ts`、`ai/verify.ts`、
> `lib/parse-filter.ts`、`routes/notification-rules.ts`、`db/schema.ts`。状态：v1（2026-10）。

## 0. 术语与字段命名（先定名，避免同义两套）
| 名 | 含义 |
|---|---|
| tier | `classifyNotification` 档位：0 强/弱噪声、1 金额+动词、2 仅金额、3 仅动词、4 无信号 |
| 入站预筛 | tier 0/4 → **不调模型**；出站佐证 = tier 2/3 的模型结果需过 `verifyParsed` |
| `channel` | **入口归因**：`nls`｜`sms`｜`a11y`｜`manual`；`input` = 解析正文（唯一必填） |
| `source` | **来源应用**：`{ package_name, source_name? }`。⚠️ 不要用它表示入口，会和 `channel` 撞名 |

## 1. `POST /api/ai/parse` 响应有 8 种形态（客户端必须按形态分支）
请求：`{ input: string(1..3000；a11y 1..8000) }`（扩展见 §5）。限流 20/min。

| # | 触发 | HTTP | code | data | parse_log_id | `outcome` |
|---|---|---|---|---|---|---|
| 1 | 入站预筛挡下 | 200 | 0 | `{items:[], raw_input, source:'prefilter'}` | 无 | `not_a_bill` |
| 2 | 快捷正则解析 | 200 | 0 | `{items, raw_input, parse_log_id, source:'quick'}` | `data` | — |
| 3 | 出站判定为噪声 | 200 | 0 | `{items:[], raw_input, source:'postfilter'}` | 无 | `not_a_bill` |
| 4 | 模型解析成功 | 200 | 0 | `{items, raw_input, parse_log_id}` | `data`（`source` 缺失，§6 补 `'ai'`） | — |
| 5 | 模型空结果 | 200 | 5001 | `null`（`fallback:'manual'`） | **顶层** | `not_a_bill` |
| 6 | AI 超时 / 上游错误 | 504 / 502 | 5001 | `null`（`fallback:'manual'`） | 无 | `unavailable` |
| 7 | 响应格式异常 | 200 | 5002 | `null`（`fallback:'manual'`） | 无 | `unavailable` |
| 8 | 入参校验失败 | 400 | 2000 | `null` | 无 | `unavailable` |

- ⚠️ #1/#3/#6/#7 **不回 `parse_log_id`** → **不存在可反馈对象**，不要回传。（#6/#7 服务端**有** `ai_parse_logs` 行——失败也要留痕、要能算失败率，只是不给 id。）判失败要看 `code`/`fallback`，**别只看 HTTP**（#5/#7 是 200）。
- **`outcome`（022 新增，机械判别，建议客户端采用）**：`not_a_bill`（#1/#3/#5：AI/规则**判非账**，不是故障）｜`unavailable`（#6/#7/#8：AI **不可用或输出不可用**）。**不变量：`items` 为空 ⇔ 顶层有 `outcome`**（有账的两态 #2/#4 不带）。客户端把失败移出用户视野后，用它把「判非账」与「AI 挂了」的本地计数分成两个桶——**不要靠 HTTP 状态或 `parse_log_id` 有无去猜**。
- **失败响应体恒为可解析 JSON 信封**（#6 的 502/504 也一样），`outcome` 恒在**顶层**：客户端即使把网络/传输异常当 `unavailable` 兜底，能拿到 body 时也能直接读 `outcome`。
- **服务端有限重试（022）**：瞬时失败（超时/网络/5xx/429/JSON 格式错/非空但全不合法）由**服务端重试 1 次**（单次超时 30s，总预算 ≈61s < 客户端 90s HTTP 超时）；401/KeyMissing/4xx 不重试。→ **客户端不要再自己对 5001/5002/502/504 重试**（两端叠加会双倍烧额度，且客户端拿不到服务端的 `failure_code` 归因）。

## 3. 规则同源下发（Q2）—— ④ 与 ⑤ **必须同批做**
- **不做映射表**（客户端已证伪）：客户端预筛是**另一套分类学**（自身通知/系统分组摘要/日报汇总/单包熔断/DB 去重），服务端是 tier 档位链；强行映射只会得到**第三种口径**。所以先做 ④（下发服务端判据），客户端命中即用**同一 `rule_id`** 计数 → ⑤ 天然同口径。
- 客户端**独有**的拦截用 `client_only.<name>` 上报，**明确标注「服务端无对应判据」、不参与误杀率比较**。
- `precheck` **由 `ai/verify.ts` 常量在发布时派生注入**（**不写在 rules.json 里**，避免手抄漂移）；`content_hash` 覆盖**已发布 payload（含 precheck）** → 代码里改判据也会换 hash、客户端会重拉。
- ⚠️ 本判据 **channel 无关**（服务端不分区 nls/sms/a11y）；客户端可在其之前先做自己的渠道门禁（那些计入 `client_only.*`）。⚠️ 因此 `a11y/sms` 词表（渠道门禁）与 `STRONG_NOISE/WEAK_NOISE`（服务端判据）是**两个层次**，重叠词条不是 bug；新增词条时先问一句：**这是渠道门禁，还是服务端判据？**（前者进 `rules.json`，后者进 `ai/verify.ts`）。
| rule_id（稳定，跨端同名） | tier | 语义（客户端要按它计数并解释「为什么没调 AI」） |
|---|---|---|
| `precheck.strong_noise` | 0 | 纯噪声 regex 命中 → 不调模型（验证码/广告/系统提示） |
| `precheck.money_verb` | 1 | 金额 + 交易动词 → **一定**调模型 |
| `precheck.weak_noise` | 0 | 弱噪声 regex，**仅在无正向信号时**才拦（顺序即语义） |
| `precheck.money_only` | 2 | 只有金额 → 调模型，但出站需**金额佐证** |
| `precheck.bare_amount` | 2 | 短句（≤30 字）光杆数字（「午饭32」） |
| `precheck.verb_only` | 3 | 只有交易动词 |
| `precheck.no_signal` | 4 | 无任何信号 → 不调模型（兜底，排最后） |
- **已实现**（本地）：payload = `precheck{schema:1, derived_from, channel_agnostic:**false**, signals{money{pattern,flags},verb{pattern,flags},bare_amount{pattern,flags,**channels:["manual"]**},bare_amount_max_len:30}, rules[15 条], should_call_ai:"tier in (1,2,3)", corroboration_required:"tier in (2,3)"}`；`schema` 不认识 → 整体忽略并降级用本地词表。**`rule_id = 'precheck.' + 服务端 reason`（逐字拼接，`+` 也不改名）**→ ⑤ 对账是机械前缀剥离，不是映射表。
- **拦不拦怎么判（客户端勿猜）**：按 `rules[]` **顺序取第一条命中**，只看它的 `tier`：`tier ∈ {1,2,3}` = 放行去调模型（即 `should_call_ai`），`tier ∈ {0,4}` = 拦。**没有 `tier:null` 的条目**；`type:'predicate'` 用 `expr` 引用 `signals`，`type:'fallback'` 是兜底（排最后）。`pattern` 是**不含分隔符的正则源码**，必须与同条 `flags` 一起编译（仅允许 `g`/`i`/`m`；**`money` 是 `gi`**——丢了会让 `rmb 100` 两端不一致）。
- ⚠️ **`channel_agnostic` 已从 `true` 翻成 `false`（2026-10-16）**：`bare_amount` 这条信号带入口约束 —— `signals.bare_amount.channels = ["manual"]`。事故依据：它 104 条线上记录里 89 条通知侧全是噪声（群编号 `209[嗨]` / 手机号 / `预计12:33` 的时间 / `90%的用户`），15 条真账全是手打短句（`工资50`/`午饭22`/`饭卡充值500`）。
  - **客户端必须做的事**：读到 `channel_agnostic === false` 时，逐条看 `signals.*.channels`，求值某条 `predicate` 规则前先确认当前 `channel` 在该信号的 `channels` 内，不在就当这条信号为 **false** 继续往下走（不是直接 tier 0 —— 还要看后面有没有别的信号命中）。
  - **不读这个字段的老客户端行为不变**（忽略未知字段、继续在通知侧用 bare_amount 放行）——那是**安全方向**（多调模型，不会误杀）。所以该字段可以随服务端先发、客户端后跟。
  - `channels` 里的 `manual` 指「手打短句这一类入口」，不是字面量来源；nls / sms / a11y 三通道都不吃它。
- **`bare_amount_max_len` 精确定义**：取客户端发来的 `input` **原串**（不是 title/body），`input.trim().length <= 30`；长度按 **UTF-16 code unit** 计（中文=1、emoji=2）——**Kotlin `String.length` 同口径**，直接可比。
- **`expr` 语法边界（客户端按封闭小语法实现，不要写表达式解析器）**：只允许三种形态——`signal`、`signal && signal`、`len<=<int> && signal`（`signal` 必须是 `signals` 的键；分隔符统一为**前后各一个空格**的 ` && `）。服务端用回归用例保证只产出上述三种（并校验引用的 signal 存在）；将来要扩形态必须**先改本契约并播报**。
- **判据不可用时怎么处置（按客户端实现定）**：任一 `signal` / 规则**编译失败**、或 `expr` 形态不认识 → **整链判据不可用 → 降级放行（fail-open）**；不可用的 `rule_id` 列表（`unusableRuleIds`）只用于**诊断与上报**。
  ⚠️ **不做「逐条丢弃」**：半链混合会制造更坏的结果——正向规则被丢掉、`no_signal` 兜底幸存时，真交易会被判成噪声（**误杀**）；而降级放行最多多调一次模型。
  ⚠️ 漂移期间客户端的 `precheck.*` 计数**不可比**（那时它根本不跑 precheck）——排障时先对 `content_hash`，再看 `client_only.precheck_unknown_expr`。

<details><summary>跨端实现现状（勿当成已生效契约）</summary>

- **`hints`：仅服务端实现**——收+校验+落 `ai_parse_logs.hints`+机械算 `hints_conflict` 并在成功响应返回；客户端 DTO 无该字段。
- **客户端未消费**：`data.source`（`quick`/`ai`/`prefilter`/`postfilter`）与失败形态的 `fallback` 字段 Android DTO 未声明 → 目前分支只能按 `code` + `items` 判。
- **`transactions.source` 取值受 DB `CHECK` 约束**：`external_intent` 等枚举外取值会被拒（zod 400 / 直写 500）；新增取值必须配一次重建表 migration。
- `POST /api/admin/notification-rules` 可发布与 `config/rules.json` 不同的内容；仓库内无调用方，外部脚本仍可调用。

</details>
- **只覆盖入站**：`precheck` 是「调模型之前」的判据；出站佐证（`verifyParsed` 的 drop 理由）在模型调用后才产生，客户端算不出来，故不在清单、也不参与 ⑤ 对比。
- ⚠️ 正则交集子集（**本轮修正**）：**允许有界 lookaround**（单字符类，如 `(?<![\d.])`、`(?!\d)`——服务端自己的判据就在用，且 Java 的定长 lookbehind 能表达）；**禁变长 lookbehind**（`(?<=a+)`，JVM 编译不过）/ 命名组 / `\p{}` / possessive / 内联 flags。服务端**启动时校验**，且**派生出的正则自己先过一遍**（有回归用例自证）。文件与 admin POST **两条发布路径都注入 precheck**（否则激活 admin 版本会让客户端丢掉整个判据）；文件里手写 `precheck` 直接 400。
- ⚠️ **禁裸 `\s`/`\S`**（同类事故第三例）：JS 的 `\s` 是 **Unicode 空白**（含 U+3000 全角空格、U+00A0 NBSP、U+FEFF），而 **Java/Kotlin 默认只有 ASCII** `[ \t\n\x0B\f\r]` → 同一 pattern 两端判决分叉（`RMB　100` / `100　元` 服务端算金额、客户端不算；极端下客户端落 `no_signal` 直接拦）。要空白请**显式列字符类**（服务端用的是 `[ \t\n\x0B\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`）；整个「任意字符」用 `[\s\S]`（两语言一致）。服务端 `regexSafetyError` 与**发布期**（`buildPublishPayload`）都会拒绝裸 `\s`。
  - ⚠️ 已知保守误拒：写成 `\\s`（字面量反斜杠+s）也会被判成裸 `\s`；当前真源不含这种写法。
- ⚠️ **判据必须自足**：`signals.*.pattern` / `rules[].pattern` **不得依赖任何未写进本契约的文本预处理**——客户端拿到的 pattern 就是完整规格，不需要自己加任何归一化步骤。
  - 反面案例（真实发生过）：`money` 曾依赖服务端内部「先剥掉千分位逗号」这一步，而它**没写进契约** → 同一段 `…支出(跨行汇款)1,000元，余额24,210.99元。` 服务端判 `money+verb`(tier1)、客户端判 `verb_only`(tier3)，**两端计数不可比**（换条文本就可能变成 P0 误杀）。形态与 `gi` 丢标志那次同源：判据依赖了隐式输入预处理。
  - 现口径：`money` 的 pattern **自己吞千分位**（`\d{1,3}(?:,\d{3})+` 支路），客户端**不做任何预处理**：`1,000元` ✓ / `24,210.99元` ✓ / `¥1,000.50` ✓；畸形分组（`1,23元`、`2.555元`）两端都**不**当金额。
  - 护栏：服务端 `tests/lib/precheck-selfsufficient.test.ts` 用**只吃载荷**的参考求值器逐条对齐 `classifyNotification`（含「把 pattern 换回旧形式必红」的鉴别力自检）；新加/改任何判据都要过它。

## 4. 拦截计数上报（Q3）—— **已实现**（`POST /api/ai/filter-report`，认证，限流 20/min）
- **不复用 `ai_parse_filters`**：那张表是「服务端挡了哪些」的**逐条事件**（DATA §10.4）；客户端上报是按窗口**聚合计数**且带客户端维度，混在一起「服务端 53%」就不可比。新表 `client_filter_stats` + `client_filter_totals`（migration021）。
- 请求：`{window_start, window_end, client_version, channel, counts:[{rule_id,count}], totals:{notifications,blocked}}`。`channel` **必填**（nls|sms|a11y|manual）且**进幂等键**（SQLite 唯一索引里 NULL 互不相等，允许 NULL 会让重复上报变多行）。
- **分母定义（写死，客户端按此实现）**：`totals.notifications` = 该渠道该窗口内**进入判据链的通知总数 = 拦下的 + 放行的**（即「分母含被拦的」）；`blocked` ≤ `notifications`，`放行 = notifications − blocked`。客户端侧从未见过「先拦后放行」二次计数的情况，故不存在重复计入。
- **窗口**：可解析、`start<=end`、跨度 ≤31 天；**无时区串按北京时间解释**（项目「今天」口径），存储与去重统一为 **UTC** `YYYY-MM-DD HH:MM:SS` → 所以 `2026-10-12T00:00:00+08:00` 与 `2026-10-12 00:00:00` 是**同一个键**。⚠️ 别用 `Date.parse` 直接归一：它对无时区串按**本机时区**解释（容器跑 UTC 就差 8h）。
- **幂等 = 覆盖**：同 (user, client_version, channel, 窗口, rule_id) 重复上报**改写** hits 而非累加 → 客户端可放心重试。
- `rule_id` 只允许 `precheck.*`（可比）或 `client_only.*`（服务端无对应，不可比）；**第三个前缀 400**。回执 `{accepted, unknown_precheck_ids}`——后者是「你的清单与我当前清单不一致」的**漂移信号**（收下但标出，不拒绝）。
- 约束：`counts` 1..200 条、`blocked <= notifications`；超限一律 400（不静默截断）。
- **admin 对照视图**：`GET /api/admin/filter-stats?days=30` → `client.by_rule[{rule_id,namespace,comparable,hits}]` + `client.by_channel/totals(block_rate)` + `client.funnel` + `server.by_reason`（**只含入站** reason，出站不在 precheck 范围）。⚠️ **不返回「误杀率」**：它必须靠语料 `expect_txn` 判定，用计数相减算出来的是编的（视图 `note` 里明说）。
- **`client.funnel`（捕获层漏斗，按前缀机械归类，不新增接口）**：`received` / `dropped` / `unparsed_ai_failed` + `by_channel[]` + `dropped_reasons[]`。归类只认 `client_only.capture_received_*`（收到）、`client_only.capture_dropped_*`（捕获层早退）、`client_only.unparsed_ai_failed`（AI 失败丢弃）；**其它 `client_only.*` 不得混进漏斗**。⚠️ `received − dropped` 只是「通过捕获层」，**不等于入账数**（后面还有预筛/解析）。管理页把它与 `ai-parse-stats.by_channel[].unavailable_count` 并排做**双失败交叉核对**（客户端显著偏低 = 内存计数被进程重启清零）。⚠️ `client_only.unparsed_input_invalid`（HTTP 400 入参非法）**明确不进漏斗**——它不是 AI 失败，混进来会虚增 unparsed。
- `client_only.*` = **客户端独有判据 + 诊断计数**（服务端无对应判据，**不可比**）；id 语义由**客户端维护**，此处为 2026-10 快照（`self_notification` 自身通知 · `duplicate_content` 5s 内容去重 · `blank_text` 空正文 · `system_group_summary` 系统分组摘要 · `summary_report` 日报/区间合计 · `promo_sentence` 促销句式 · `marketing` 营销词且无强交易特征 · `not_financial` 账务判据未过 · `ai_memory` 5min 长窗 · `ai_muted` 单包熔断 · `db_duplicate` 1s 去重 · `list_page` A11Y 账单/明细**列表页**（双条件：页面可见文本里金额节点 ≥3 **且**命中列表词）· **`precheck_unknown_expr` 漂移诊断，非拦截** · **`unparsed_ai_failed` AI 失败丢弃——**仅服务端 `outcome=unavailable`**（超时/上游错误 502·504/格式异常 5002/网络/未知；⚠️ **不含 `code=5001` 的「模型空结果=判非账」分支**），客户端处置计数而非拦截——服务端无判据，也不进 `totals`，留痕在 `ai_parse_logs`** · **`unparsed_input_invalid` HTTP 400 入参非法（input 空/超长）——客户端请求问题，非 AI 故障；与 `unparsed_ai_failed` 分桶后「双失败交叉核对」才不被多算污染；不进 `totals`**）。
  接受诊断类条目上报（否则漂移没人看得见）：服务端只搬计数，**不维护 id→语义 映射**（映射会腐）——语义真源在客户端。
- **可选云控键**（渠道门禁调参，缺失时客户端用内置默认）：`a11y.list_page_keywords`（非空字符串数组）、
  `a11y.list_page_min_amounts`（正整数）。服务端 `validateRules` 对它们做**出现即校验类型**（缺失放行）。
  ⚠️ 服务端 `classifyNotification` **不读这两键**——它们纯属客户端渠道门禁，**不改变 `precheck.*` 判决**，
  因此 ⑤ 对账不受影响；但它们进 `content_hash`，改了会让客户端重拉（正是调参想要的）。

## 5. 入参扩展（Q4）—— 收，但 `hints` 不进 prompt
```jsonc
{ "input":"…", "channel":"nls",
  "source": {"package_name":"com.tencent.mm","source_name":"微信支付"},
  "title":"…", "body":"…", "received_at":"2026-10-12T23:40:00+08:00",
  "hints": {"amount_cents":3200,"merchant":"美团","account_name":"微信","direction":"expense"} }
```
- `input` 仍唯一必填（向后兼容）。**长度：一般渠道 ≤**3000；**a11y 放宽到 8000**（整页无障碍文本天然更长）。a11y 超 8000 由服务端**头部截断**后照常解析（降级、非失败，不置 `failure_code`）；其它渠道超 3000 返回 400，但会**落一行 `failure_code='input_too_long'` 的日志**（不再是无痕黑洞）。`title`/`body` v1 **只收 + 校验 + 落库**，**暂不参与**去噪/佐证：
  body 变长会让 tier2「短句光杆数字」判据（len≤30）失效，属独立行为变更，不混做。
- `received_at` **必须带时区偏移**：服务端取它的**北京日期**作为该请求的「今天」（跨午夜迟发不写错日期）；
  越出 [今天-7, 今天+1] 则忽略并回落今天（手机时钟护栏）；锚定值在 quickParse / prompt / 校验间保持一致。
- ⚠️ `source.source_name`：服务端已有 `source_mapping`（包名→友好名）**唯一真源**；请**必发 `package_name`**，友好名可选且仅作参考。
- ⚠️ `hints` v1 **只落库、不喂 prompt**（进 prompt 会让模型抄 hint、绕过金额佐证→假账）；响应新增可选 `hints_conflict`。
  落库：`ai_parse_logs` 加 `channel/source_package/received_at/hints`，`ai_parse_filters` 加 `channel/source_package`（migration019）。

## 6. 出参扩展（Q5）—— 全部**机械推导/抽取，不进 prompt**；`method` 复用 `account`
| 字段 | 取值 | 来源（均为机械，模型不参与） |
|---|---|---|
| `source` | `quick｜ai｜prefilter｜postfilter` | 补齐 #4 缺失的 `'ai'` |
| `extra_items_dropped` | int（**恒出现**，0=没丢） | 因「一次解析只回一笔」被裁掉的条数；**不含**出站 verify 丢弃（那是 `source:'postfilter'`）。全部条目仍落 `ai_parse_logs.parsed_items` |
| `merchant` | string｜null | 商户关键词/描述前缀抽取（供分类预填与学习）；与 `description` 并存 |
| `order_no` / `card_tail` | string｜null | 正文正则（订单号/流水号、`尾号\d{4}`）；**不让模型复制**（纯复制必幻觉） |
| `balance_after_cents` | int｜null，**仅提示** | 正文「余额/剩余」抽取；**语义未定**（可用余额 vs 账户余额无法区分） |
| `balance_text` | string｜null | 上项命中的**原始片段**（含「可用余额」等前缀词）→ 客户端按前缀做**同模板自比** |
| `time` | `HH:mm`｜null | 正文时刻抽取；日期仍在 `date`。**已核实**与 `POST /transactions` 同格式（`^\d{2}:\d{2}$`） |
| `confidence` | `high｜medium｜low`（**枚举，非 0~1**） | 派生：quick? + 分类是否精确命中 + 金额是否有佐证 |
| `confidence_reasons` | string[] | 上述判据的机械原因（阈值可审计） |
| `needs_review` | boolean | **服务端用唯一阈值算**：`verifyParsed=review`／分类未精确命中／金额来自裸数字 |
- **⚡ 取消批量记账（2026-10，产品决定）**：`POST /api/ai/parse` 的 `items` **恒 ≤ 1**——多笔时服务端按唯一标准挑一笔（① 金额有货币单位佐证 ② 信息完整度 ③ 金额降序 ④ 模型原序，实现见 `server/src/lib/main-item.ts`），把被裁条数放 `extra_items_dropped`。
  - 客户端**不要再自己挑**（此前 `maxByOrNull { aiItemScore }` 是**静默丢账**，与「失败绝不静默」冲突）→ 直接用 `items[0]`，用 `extra_items_dropped` 计数告警（`client_only.ai_extra_items`）。
  - `POST /transactions` 的 `items[]` 批量**保留**（CSV 导入/离线补传依赖），两处不要混为一谈。
- **客户端请用 `needs_review` 作「不自动入账」判据，不要自己对 `confidence` 设阈值**——否则又是两套阈值（本项目顽疾）；`confidence` 仅供展示/排序。
- `confidence` **不是模型自评**（模型根本不输出它），派生自 tier/quick/精确分类/金额佐证 → 语义稳定、可回归；**不要**用 0~1 浮点。
- `card_tail` 与 `balance_after_cents`/`balance_text` **必在同一 items 元素**（按元素抽取，抽不到则同为 null）。
- `hints_conflict` 只反映「客户端 hint 与文本不一致」，属 **hint 质量问题**，**不进** `needs_review`/`confidence`；客户端用作本地诊断即可，**不据此降级或拒收**（本地正则不得间接决定账目）。
- 模型只输出 `type/amount/category/description/date/account/target_account`：再加 7 个键会每次多输出约 7×N 个键，且 identifier 属纯复制（幻觉高发）→ **不加**；落库**零 migration**（`parsed_items` 等都是 JSON TEXT）。
- ⚠️ 这些是**解析元数据**不是账本字段（提交 `POST /transactions` 会被 zod 剥掉，不污染账本）；`balance_after_cents` **不得**用于写余额（唯一写入口 = 归属账单增量 + 手填覆盖，DATA §12）。

## 7. 兼容与灰度（Q6）—— 确认可行
- payload **只加键、不改既有键语义**；新增键一律可选且有默认值。
- 客户端：**未知键必须忽略**（Moshi 不要开 failOnUnknown）。
- 服务端：zod `.parse()` 会**静默剥离**入参未知键 → 客户端新增入参在服务端加字段前**不可依赖**。
- 响应无 schema 校验（加键天然向后兼容）；`client_version` **只记录与统计**、**不用它分叉行为**（不可测），能力协商用 `precheck.schema`。
- 失败语义不变：解析失败保持 200 + `5001/5002` + `fallback:'manual'`；超时 504、上游错误 502。

## 8. 相关规则的归属（**不在这里重复**）

- **规则内容真源 / 发布与回滚 / 启动 fail-fast** → [ARCHITECTURE.md §3.7](ARCHITECTURE.md)
- **客户端支持基线（≥1.5.0）与 `versionCode` 纪律** → [ARCHITECTURE.md §3.8](ARCHITECTURE.md)
- **护栏写法**（按分支枚举配「数据非空」构造、变异自检、清单按基线版本生成）→ [ARCHITECTURE.md §7.2](ARCHITECTURE.md)
- **语料形状**（`testcases` 的 `expect_tier`/`expect_txn`/`expect_reason`）由 `server/config/rules.json` 与 `lib/notification-rules.ts` 的 `validateRules` 定义。⚠️ 语料本体、本附录的共享导出件、对账 payload 都属**开发阶段产物**，专项结束后删除；**需要长期固化的语义只留在上面三处**。
- **两个 hash 的算法与用途（别把两者搞混）**：
  - `content_hash` = sha256(canonical JSON of **发布载荷**)，载荷 = 文件（剔除 `testcases`）+ **代码派生的 `precheck`**；它是 `GET /api/config/notification-rules` 的 **ETag**，也是 `notification_rules.content_hash`。
    ⇒ **改了判据代码（不只文件）也会换 hash → 客户端自动重拉**。
  - `corpus_hash` = sha256(**`testcases` 数组**的 canonical JSON)；用于让客户端核对自己 vendor 的语料副本是否漂移。
    ⇒ **改语料不会换 `content_hash`**（不会因为改一条用例就让全体客户端重拉）。
  - canonical JSON = **递归按键名排序、无空白**；只含字符串/整数/数组，不含浮点，故两端可直接复现。
  - 语料变更的流程：服务端改 `rules.json` → 同一条命令算出新的 `corpus_hash` → **手动播报给对方**，对方同步 vendor 夹具即可（不需要发版）。

## 9. 失败可观测与重试责任（服务端实现，migration 022）

客户端把「解析失败 → 落待审列表」收紧为「失败即不打扰用户 + 只计数」后，**用户视野里再无失败**；
于是「AI 挂了」只能由服务端指标兜住。022 起：

- `ai_parse_logs` 新增两列（都可空，老行为 NULL）：
  - `failure_code`：`lib/ai-failure.ts` 的枚举（`AI_TIMEOUT` / `AI_NETWORK_ERROR` / `AI_RATE_LIMIT` /
    `AI_API_ERROR` / `AI_EMPTY_RESPONSE` / `AI_KEY_INVALID` / `AI_KEY_MISSING` / `parse_format` /
    `parse_invalid` / **`input_empty` / `input_too_long`**）。**NULL = 本次没有失败**。
  - `attempts`：本次实际调了几次模型（服务端同步重试，1 = 没重试）。
- **「判非账」不是失败**：`status='empty'` 且 `failure_code IS NULL` = AI 回了 `[]`（明确判非账）。
  旧口径把 `empty` 计入「非成功」，等于把「AI 正确回答『这不是账』」当故障、活埋了真正的失败信号。
- `GET /api/admin/ai-parse-stats` 新增（既有键语义不变）：
  - `overview.unavailable_count / unavailable_rate`（= `error` + `timeout`）
  - `overview.not_a_bill_count / not_a_bill_rate`
  - `overview.retried_count`（`attempts > 1` 的请求数）/ `retry_rescued`（重试后成功）
  - `by_failure_code[{failure_code, count}]`、`by_channel[{channel, total, success_count, not_a_bill_count, unavailable_count, unavailable_rate}]`
    （`channel` 为空的老包归 `unknown`）
  - `recent_failures[]` 追加 `failure_code / attempts / channel`
- **重试责任在服务端**：瞬时失败（超时/网络/5xx/429/JSON 格式错/非空但全不合法）重试 **1 次**，
  单次超时 30s、总预算 ≈61s < 客户端 90s HTTP 超时；401/KeyMissing/4xx 立即失败（配置/请求问题，重试无意义）。
  ⇒ **客户端不要再对 5001/5002/502/504 重试**（只需保留 IOException 重试）。
- **`outcome` 字段**（见 §1）是给客户端的**机制判别**：`not_a_bill` vs `unavailable`。
  服务端内部的细粒度原因看 `failure_code`，客户端只需要两桶。
- **入参黑洞已收口**：`input` 空 / 超长此前 **400 且零日志**（客户端看到失败、服务端什么都看不到）。
  现在：a11y 放宽/截断（见 §5），其它渠道超限也落 `failure_code='input_too_long'`、空输入落 `'input_empty'`。

## 10. A11Y 摘取 profile（`rules.json.a11y`，跨端契约）

把 A11Y 捕获层里**仍硬编码在客户端**的「摘取策略」变成**可下发配置**（改 `rules.json` → `content_hash`
变 → 客户端重拉，**免发版**）。新增/改版支付 App 不再必然走客户端发版。

- ✅ 只做**摘取**（选/取文本：词表、正则、标签、节点锚点）。
- ❌ 不做**判定**——「是不是账」仍归 AI（原则 1）；profile **不得**短路判定链。
- ❌ 不引入隐式预处理（原则 7）：profile 里的正则就是完整规格，客户端不得对其做归一化。

**现状（为什么是「补」而不是「重建」）**：`a11y` 已热的 9 键 = `embedded_payment_apps` ·
`success_keywords` · `embedded_success_keywords` · `common_exclude_keywords` ·
`wechat_alipay_exclude_keywords` · `amount_regex` · `cooldown_minutes` · `list_page_keywords` ·
`list_page_min_amounts`。本轮把仍冷的四类上云：① `findMerchant` 的标签；② per-App 的
`amount_regex`/`success_keywords`（原为全局单例）；③ `viewIdResourceName` 锚点（原只打日志）；
④ `LIST_PAGE_KEYWORD_HEAD_CHARS = 24`（原写死）。

新增三个**可选**键（缺失 = 行为与今天完全一致）：

| 键 | 类型 | 语义 |
|---|---|---|
| `profiles_schema` | positiveInt | 版本守卫：客户端不认识（缺失或 ≠1）→ **忽略整个 `app_profiles`**，退回全局键 |
| `merchant_labels` | string[] | `findMerchant` 的标签（**原客户端硬编码 9 个标签已上云**，值/顺序不变 ⇒ 行为不变） |
| `app_profiles` | Record\<包名, Profile\> | per-App 摘取覆盖；**逐键回退**（`profile[key]` → 全局 `a11y[key]` → 客户端内置） |

`Profile` 各键（全部可选，出现才覆盖）：`success_keywords`(string[]) ·
`embedded_success_keywords`(string[]) · `exclude_keywords`(string[]) · `amount_regex`(string) ·
`merchant_labels`(string[]) · `list_page_head_chars`(positiveInt) · `amount_view_id`(string) ·
`merchant_view_id`(string)。

**语义（冻结）**

1. **逐键回退，不是整块替换**：`profile[key]` → 全局 `a11y[key]` → 客户端内置默认。profile 只写它要覆盖的键；
   未写的键**必须**继续从全局取（不得因出现 profile 就丢掉全局值）。
2. **作用域**：profile 只在该 `package_name` 的事件里生效；全局键对所有白名单包生效。
3. **`exclude_keywords` 语义**：`profile.exclude_keywords` **出现 → 完全替换**该包排除词
   （`[]` = 该包不设排除词）。**不出现 → 用该包的全局作用域默认**：`embedded_payment_apps` 里的普通包 =
   `common_exclude_keywords`；**微信/支付宝（两特例，不在 embedded 列表）= `common_exclude_keywords ⊕
   wechat_alipay_exclude_keywords`**。⚠️ 这是改造前行为，**无 profile 时必须 100% 等价**。同理
   `success_keywords` 在 embedded 普通包上还会并入 `embedded_success_keywords`（全局与 profile 各按自身
   作用域），微信/支付宝不并入。
4. **viewId 锚点**：与节点 `viewIdResourceName.substringAfterLast('/')` **精确相等**才命中；命中则
   **优先于**文本/正则启发式；未命中 → 回退文本启发式（fail-open）。
5. **fail-open / 版本协商**：客户端不认识 `profiles_schema`（缺失或 ≠1）→ **忽略整个 `app_profiles`**，
   退回全局键（= 今天行为）。单键不合法（类型不符 / regex 编译失败）→ 该键回退全局；全局再失败 → 内置默认。
   **任何回退都要 warn（带 package + key）**，否则「profile 没生效」不可观测。
6. **自足**：`amount_regex` 是完整规格；语法须落在安全子集（JS/Kotlin 交集；禁裸 `\s`、变长 lookbehind、
   命名组、`\p{}`、possessive、内联 flags；允许有界单字符类 lookaround）——服务端发布期校验，不合格拒绝发布。
7. **不判定**：profile 只能选/取文本，不得表达「是不是账」。
8. **hash / 幂等**：新增键进 `buildPublishPayload` → 进 `content_hash`（`GET /api/config/notification-rules`
   的 ETag）；改 profile ⇒ hash 变 ⇒ 客户端自动重拉；回滚沿用 `notification_rules` 的激活/回滚。
9. **前向兼容**：客户端忽略未知键（不 failOnUnknown）；服务端 `validateRules` 对新增键
   **出现即校验类型、缺失放行**（与 `list_page_*` 同款）。
10. **孤儿 profile 禁止**：profile 包名**必须 ∈ `embedded_payment_apps`**——否则该包不在
    `serviceInfo.packageNames` 里、根本收不到事件，配置就是**静默空转**。服务端校验并**拒绝**孤儿 profile。

> ⚠️ **profile 内数组键允许空数组**（`[]` = 显式清空，见语义 1/3）——`"出现"` 本身就是覆盖信号，
> 否则 `exclude_keywords` 永远无法清空（默认是全局作用域默认），语义 3「出现即完全替换」直接失效。
> **全局 `a11y.*` 数组仍沿用非空校验**（两者语义不同，不套用同一规则）。

**客户端契约**：`refreshRulesIfNeeded()` 解析 `profiles_schema`（守卫）+ `app_profiles` 快照；事件里按
`packageName` 取 profile、逐键回退（语义 1）。`findMerchant` 改用配置的 `merchant_labels`（P2 先试
`merchant_view_id` 锚点再标签启发式）；`findAmount` P2 先试 `amount_view_id` 再 `amount_regex`；
列表页 `list_page_head_chars` 可配（缺省 24）。DTO `A11yRulesDto` 增可选字段（缺失 = null → 内置默认）。

**验收**：服务端——类型 / 安全子集 / 上限 / 包名非法 / 孤儿 → **拒绝发布**，缺失 → 放行，
profile 变更 → `content_hash` 变；客户端——逐键回退矩阵（profile 命中 / profile 缺键 / 全局缺键 → 内置）、
schema 不认识 → 忽略 profile、regex 编译失败 → 回退、viewId 锚点命中 / 未命中；
**回归**——无 profile 时既有 `a11y` 全局键行为 100% 等价。

**迭代闭环**：新增支付 App / 改版 → **先加 profile（热，天级）**；只有 profile 表达不了
（canvas/WebView/纯图片、页面结构剧变）才发版（冷）。触发信号：客户端漏斗 `dropped.a11y.*` 按包分解 +
该包 `unparsed_ai_failed` / 服务端 `not_a_bill_rate`；admin 裁决「判据缺失」→ 产出 profile/规则 diff 候选。

**分期**：P1 = `merchant_labels` + `app_profiles`（不含 viewId）+ 逐键回退 + schema 守卫；
P2 = `viewId` 锚点 + `list_page_head_chars`；P3（冷，发版）= canvas/WebView/OCR 兜底 + 陌生页面 node-tree 样本上报。

**服务端校验 / 发布实现细节** → [ARCHITECTURE.md §3.7.1](ARCHITECTURE.md)（`validateRules` 的类型/上限/孤儿/安全子集、
`buildPublishPayload` 与 `content_hash`）。

## 11. 客户端拦截内容采集与规则闭环（P1 已实现 · 归表已定）

> 状态：**P1 双端已实现**。服务端：`prefilter_policy` 云控归表（§11.2）、`POST /api/ai/capture-report`（§11.3）、
> `client_capture_samples` 表 + 30 天保留（§11.4）、admin `/api/admin/capture-samples`（读+标注）与
> `/api/admin/filter-samples`（forward 侧原文，§11.6）。
> Android：归表查表（forward/sample）+ 丢弃点采样 + `capture-report` 上报；web：`AdminSamplesPanel` 两侧来源切换。
> **P2 待硬化**：隐私开关 / 脱敏 / 保留期（§11.5）。
> 原则（不变）：**AI 是唯一裁判**；正则是「排除 100% 不是账」的筛子，冲突以 **AI 为准**。
>
> **现状缺口**：客户端在本地丢掉的 A11Y 页面/通知内容，服务端**只收到聚合计数**（§4 `filter-report`），**看不到内容**。
> 于是「哪些通知/页面可以安全排除」没有证据，规则只能盲维护。

### 11.1 两条通道（判定归属）

| 通道 | 谁判 | 做法 | 成本 |
|---|---|---|---|
| **B 转发**（沿用 `POST /api/ai/parse`，改客户端行为） | **服务端预筛** | 客户端把**弱证据拦截**改为转发；服务端预筛在调模型前挡下 → 落 `ai_parse_filters`（**含原文/包名/channel**）；回 `outcome=not_a_bill` | 不烧 AI；请求量升 |
| **A 采样**（新端点） | 客户端（本地丢） | 对**必须本地丢/零证据**的（自身通知/空文本/系统摘要/内容去重/熔断/A11Y 防抖·白名单外）**采样上报内容** → 样本表 | 0 AI；每条一次请求 |

**B 的客户端改动**：只保留「零证据快速丢」在本地；其余**有证据但不确定**的正则拦截一律转发 `/parse`。
服务端预筛是判据真源，天然消除「两套口径」。请求量会升，**随规则收敛逐步下降**（已确认取舍）。

### 11.2 归表（**策略由服务端下发**，不发版维护）

**机制（一次发版引入，之后免发版）**：新增可选云控键 `prefilter_policy`：
`Record<rule_id, 'block' | 'forward' | 'sample'>`。客户端在每个拦截点算出 `rule_id` 后查这张策略表：
- `forward` → **把原文转发 `POST /api/ai/parse`**（服务端预筛判，落 `ai_parse_filters` 含原文）；
- `block` → 本地丢；
- `sample` → 本地丢 + 采样上报（§11.3）。

**缺省/缺失 = `block`**（= 今天行为，旧快照/旧客户端零变化）。`content_hash` 覆盖它 ⇒ 改归表 = 改 `rules.json`
⇒ 全体客户端重拉。服务端 `validateRules` 校验 `rule_id` 的**命名**（`precheck.*` / `client_only.*`，与 ⑤ 上报同源）
与 `action`（三值），缺失放行；「是否属于**已知**客户端判据」由 `tests/lib/notification-rules.test.ts` 对**闭集**断言
（写错的 id 云控会**静默不生效**，所以只校验格式不够）。

**初始 `prefilter_policy`（本次定的默认值）**：

| 类 | 规则（`rule_id` 示例） | 默认 action |
|---|---|---|
| **K** 结构/平台/去重（拿不到文本，或 100% 不是账） | 自身通知 · 空文本 · 系统分组摘要 · 内存/DB 去重 · 长窗记忆 · AI 熔断 · **云控 precheck**（服务端自己的判据） · NLS/SMS 的结构性早退 · A11Y 的 `no_root`/`root_mismatch`/`no_activity`/`no_page_token`/`debounce`/`page_dedup` | `block` |
| **F** 有证据、不确定的**文本判断** | `summary_report`（日报） · `promo_sentence`（促销句式） · `marketing`（营销词） · `not_financial`（账务黑名单） · `list_page`（列表页） | `forward` |
| **L** A11Y 页面级**摘取**判据（整页重，不转发） | `a11y/not_whitelisted` · `not_payment_activity` · `no_success_keyword` · `excluded` · `bad_amount` · `history_date` | `sample` |

> 归表是**默认值不是硬编码**：想收紧/放宽某条（如把 `marketing` 改回 `block`），**改 `rules.json` 即可**——
> 这就是「减少 app 发版」的落点。仅当客户端完全不认识某 `rule_id`（新判据类型）才需要发版。

### 11.3 通道 A 端点：`POST /api/ai/capture-report`（认证，限流 20/min）

```jsonc
{
  "client_version": "1.7.0",
  "window_start": "2026-10-14 00:00:00",   // 北京墙钟，同 filter-report
  "window_end":   "2026-10-14 23:59:59",
  "samples": [{
    "channel": "nls|sms|a11y",
    "package": "com.tencent.mm",
    "kind": "notification|a11y_page",
    "stage": "capture|prefilter",            // 哪一层丢的
    "blocked_by": "client_only.capture_dropped_a11y_not_whitelisted|client_only.MARKETING|…",
    "tier": 0,                                // 可选
    "received_at": "2026-10-14T12:31:00+08:00",
    "text": "…（按开关：脱敏预览 或 原文；可 null）",
    "text_len": 128,
    "content_hash": "sha256:…",
    "redacted": true
  }]
}
```

- 响应 `{code:0,data:{accepted,duplicates},message:''}`；字段/窗口非法 → 400 `2000`；超限 → 400。
- **幂等**：`UNIQUE(user_id, content_hash, blocked_by)` —— 同一样本重发 = `duplicates`（best-effort **原窗口重发**安全）。
- **上限**：`samples ≤ 50/请求`；`text ≤ 2000 字符`；`channel` ∈ 三渠道。

### 11.4 服务端存储：`client_capture_samples`

`id · user_id · client_version · channel · package · kind · stage · blocked_by · tier · received_at · text · text_len · content_hash · label · created_at`

- 索引 `(created_at)` / `(blocked_by)` / `(package)`；`UNIQUE(user_id, content_hash, blocked_by)`。
- **保留期 30 天**（scheduler 清理）；与 `filter-report` 的聚合计数（`client_filter_stats`）**分开存**。

### 11.5 隐私与开关（**P1 采集期决策**）

- **P1（信息收集期）：不设隐私开关，默认采集原文**（已确认取舍：先把「被拦了什么」拿到，规则收敛后再收口）。
- ⚠️ **P2 必须回填（上线前硬化）**：opt-in 开关、`redacted`（首 N 字）、保留期、admin 读原文审计——
  沿用 PRODUCT §6.1（日志脱敏） 的合规口径。本节的「默认采原文」是**阶段性**的，须在 P2 关闭。
- 全程不变：**绝不写 `transactions`、绝不调 AI、绝不回推客户端。**

### 11.6 闭环：样本 → 规则

```
丢弃点 ──A 采样──► client_capture_samples         ┌─ B 转发 ─► ai_parse_filters（服务端预筛，含原文）
                        │                          │
                 admin「被拦样本」review（是账/不是账，同 admin/unparsed 裁决样式）
                        │
             per-rule 精度（命中次数 × 标注）= 误杀率 ──► 调 rules.json / verify.ts ── 发布 ──► 客户端重拉
                        │
        「其实是账」──► rules.json.testcases(expect_txn=true) ──► 语料护栏防回归
```

- **采集 ≠ 找回**：采集后这笔**仍没记上**；补账要另走「候选池 → 用户确认」（`回推客户端待确认` 已明确不做）。
- **定位**：闭环只改「规则**可见/可改**」，**不是漏账补偿**。

### 11.7 双端职责

- **Android**：B（弱证据改转发）· A（丢弃点采样 + `content_hash` 去重 + per-package daily cap + best-effort 窗口重发，复用 `PrefilterReportImpl` 模式）。**P1 无隐私开关、默认采原文**（§11.5）；opt-in / 脱敏是 **P2**。
- **server**：A 端点 + `client_capture_samples` 表 + 保留期清理 + admin「被拦样本」页（分组 / 标注 / 导出 `testcases`）+ **`filter-samples`**（forward 侧原文）+ 审计；B 沿用现有 `/parse` 预筛（已落 `ai_parse_filters`）。
- **web**：admin review 面（两侧来源切换；不采集）。

### 11.8 决策记录（P1）

| 项 | 决策 |
|---|---|
| **归表** | 见 §11.2；由服务端 `prefilter_policy` 下发，**免发版维护** |
| **`prefilter_policy` 落地** | 已落 `server/config/rules.json` + `validateRules`（键必须是合法 `rule_id`、值 ∈ block/forward/sample，缺失放行）；随 `buildPublishPayload` 进 `content_hash` |
| **B 覆盖** | F 类 5 条（日报/促销/营销词/账务黑名单/列表页）转发；K/L 不转发 |
| **采样** | `content_hash` 去重 + 每 (package, rule) 每天 cap（20）+ 每用户每天总量 cap（200）+ fire-and-forget |
| **A11Y 采样形态** | **不采整页**；结构摘要（节点数 / 成功词命中 / 金额候选数 / 列表词位置）+ 命中片段（前后各 ~30 字） |
| **标注** | ① 离线用服务端分类器（必要时 AI）**预打标**（不进线上链路、不写账）；② **admin 人工裁决为准**（同 `admin/unparsed`），「是账」→ `testcases(expect_txn=true)` |
| **隐私** | P1 不设开关、默认采原文（§11.5）；P2 硬化 |
| **与 `filter-report`** | 并存（聚合计数 vs 样本），不合并 |
| **老客户端 404** | 已确认安全（客户端 `catch` 404，不崩）；**不加 no-op 桩** |
| **web review 面板** | 已实现：`AdminSamplesPanel`（days/channel/blocked_by/package 筛选 + Top 汇总 + 列表 + 标注 `is_bill\|not_bill`），入口在管理面板「自动化」组 |
| **forward 通道内容可见** | admin `GET /api/admin/filter-samples`（读 `ai_parse_filters.raw_input`）：F 类改 forward 后只有计数拦不住盲改，原文必须可 review（同一 tab 的第二侧） |
