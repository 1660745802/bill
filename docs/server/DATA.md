# 数据模型

> 表结构定义**以代码为准**：`server/src/db/schema.ts`，本文只描述设计意图与注意事项。

---

## 1. 概览

| 项 | 约定 |
|----|------|
| 存储引擎 | SQLite 3（单文件，零运维） |
| 金额存储 | **整数（分）**，¥32.50 = 3250 |
| 时间格式 | ISO 8601 字符串（SQLite 无原生日期类型） |
| 版本管理 | `schema_migrations` 表 + `server/src/db/index.ts` 启动时执行 |
| 查询规范 | 业务查询必须带 `user_id` + `status='confirmed'` + `deleted_at IS NULL`（除回收站/管理员） |
| WAL 模式 | 开启，提升并发读 |
| 外键约束 | `PRAGMA foreign_keys = ON` |
| **「今天」的口径** | **北京时间（UTC+8）**，全仓唯一定义，见 §1.2 |

**P0 阶段补强（migration 010）**：所有外键添加 `ON DELETE` 策略（CASCADE / SET NULL）。

### 1.1 数据隔离原则
- 所有业务表带 `user_id`
- 每次查询/写入自动附加 `WHERE user_id = ?`
- **用户之间完全隔离**；管理员默认不跨用户查询，排障时可经管理面板查看他人明细/
  解析原文，且**必写审计日志**（见 [ARCHITECTURE.md §5.3](ARCHITECTURE.md)）

### 1.2 「今天」= 北京时间

「今天」统一为北京时间，**唯一定义在 `server/src/lib/date.ts`**：
`today()` / `toDateStr()` / `dateOffset()` / `monthOffset()` / `monthOffsetFrom()` /
`daysUntil()` / `beijingYearMonth()`。
行情门禁（§11）也改用同一份 `beijingNow()`，不再自己算一遍时区。

**快照日期语义确实变了**：历史 `snapshot_date` 不动，但新写入的快照在北京时间
00:00–08:00 之间落在「当天」而不是「昨天」。这是有意的口径纠正，不是 bug。

前端 `web/src/utils/date.ts` 的 `today()` 取**浏览器本地时区**（= 用户时区），
对国内用户即北京时间；不用 `toISOString()`（那是 UTC）。
⚠️ 海外用户前端与服务端会差一天，这是刻意取舍，见该文件头注释。

---

## 2. 核心表（Migration 001）

### 2.1 users / invite_codes
- `users.role`: `admin` / `user`
- `users.is_active`: 0=禁用（仍保留数据，但不可登录）
- `invite_codes.used_count < max_uses` 且 `expires_at` 未过期 才有效

### 2.2 categories
- 默认支出 12 项（餐饮/交通/购物/住房/娱乐/医疗/教育/通讯/日用/服饰/人情/其他）
- 默认收入 7 项（工资/奖金/理财/兼职/红包/退款/其他）
- 注册时事务内为每个新用户自动生成

### 2.3 accounts
- 渠道枚举（历史兼容）：`cash | wechat | alipay | bank | credit | other`；资产分类（现行）：`asset_type`（`liquid | savings | investment | credit | loan | property | other`）
- **余额唯一真源**：`accounts.balance`（Migration 017 起），由「有归属流水增减（`applyTxn`）」与「手填余额覆盖 + 推进 `balance_as_of_txn_id`（`setManualBalance`）」共同维护；历史补录快照（`date < latest`）只写 `asset_snapshots` 不覆盖实时余额（详见 §12）

### 2.4 transactions（核心）
```
source:       manual | ai | import_csv | app_notification | ocr | subscription
client_type:  web | app_android | app_ios | import_script
status:       confirmed | pending  （pending 不计入统计）
tags:         JSON 数组字符串
ai_raw_input: AI 记账时的原始输入（可追溯）
deleted_at:   软删除标记，30 天后可清理
```

**幂等键**：`UNIQUE(user_id, client_id) WHERE client_id IS NOT NULL`

### 2.5 budgets
- `category_id = 0` 表示总预算（SQLite UNIQUE 对 NULL 不生效，用 0 作哨兵）
- `month = 0` 表示全年预算（period='yearly'）
- `UNIQUE(user_id, category_id, year, month)`

### 2.6 ai_conversations
- `session_id`：UUID，区分不同对话
- `role`：user / assistant / system
- `metadata`：JSON（token 用量、模型名）

### 2.7 settings / user_settings
- `settings` 全局级（admin 管）
- `user_settings` 用户级覆盖（PK = (user_id, key)）
- 读取优先级：`user_settings` > `settings`

---

## 3. P1 新增表

| Migration | 表 | 用途 |
|-----------|----|----|
| 002 | `ai_parse_logs` | AI 解析质量日志（`final_items` 由落地回填写入） |
| 004 | `ai_memories` | AI 全局记忆（preference/habit/rule/context） |
| 005 | `subscriptions` | 订阅管理（cycle + next_payment_date） |
| 006 | `app_logs` | 应用运行日志 |
| 007 | `notification_rules` | 通知记账规则云控（version + ETag 缓存） |
| 008 | `financial_goals` / `goal_progress` / `asset_snapshots` / `recurring_patterns` | 财务工作台 |
| 012 | `ai_parse_filters` (+ `transactions.parse_log_id`) | 预筛记录 / 落地追踪（详见 §10.4） |
| 013 | `asset_snapshots.quantity` / `.total_invested` | 资产快照支持份额与账户级净投入（详见 §10.1） |
| 014 | `investments` / `investment_quotes` | 按标的持仓 + 行情历史（详见 §10.2 / §10.3） |
| 015 | `ai_parse_filters`（幂等补建） | 修生产库缺表（详见 §10.4） |
| 016 | 删 `investments.cost_basis`、`asset_snapshots.quantity`/`.total_invested`；加 `accounts.invested_total` | 单只不再记成本；总投入搬到账户（详见 §10.5） |

### 3.1 accounts 扩展（migration 008）
```
asset_type: liquid(活期) | savings(定期) | investment(理财) | credit(信用卡) | loan(贷款) | property(不动产) | other
currency:   CNY（默认）
credit_limit, due_day, billing_day: 信用卡专用
note:       自由备注
```

### 3.2 ai_memories
```
category: preference | habit | rule | context
source:   manual（用户添加；唯一会被注入 prompt 的值） | ai_suggested（AI 自动；无写入方，历史行保留）
```
**安全约束**（P0 安全加固）：注入 LLM 时只取 `source='manual'`，防止 AI 自我污染。

### 3.3 subscriptions
- `cycle: monthly | quarterly | yearly`
- `next_payment_date`：scheduler 扫描触发提醒/自动记账
- 索引 `(user_id, status)` + `(user_id, next_payment_date)` — 待 scheduler 全量后扩展 partial index

### 3.4 asset_snapshots
- 月度账户余额快照（`UNIQUE(user_id, account_id, snapshot_date)`）
- **谁在读**（四方，删表会全部 500）：
  - `GET /api/assets/portfolio` —— 曲线、每日覆盖率、上一次完整读数
  - `GET /api/stats/dashboard` 与 `POST /api/stats/analysis` —— 净资产（经同一个读模型）
  - `PUT /api/assets/snapshots` / `setManualBalance()` —— 手填时落的凭证行（写）
- 曲线由 `lib/portfolio.ts` 的 `curve` 提供（含覆盖率与持仓/现金拆分）

### 3.5 recurring_patterns
- AI 检测或手动标记的固定收支
- `frequency: monthly | weekly | biweekly | quarterly | yearly`
- `confidence: REAL`（AI 检测时 < 1.0）

### 3.6 financial_goals + goal_progress
```
type: saving | debt_payoff | investment | custom
status: active | completed | paused | abandoned
```
- `goal_progress` 自动清理（迁移完成/放弃的目标）

---

## 4. P2 规划表（未实施）

| 表 | 阶段 | 状态 |
|----|------|------|
| `debts` + `debt_payments` | P2c 负债中心 | 📋 |
| `investments` + `investment_quotes` | 投资理财（migration 014） | ✅ 见 §10.2 / §10.3 |
| `holdings` + `holding_transactions` | Phase 4 投资追踪（早期命名，实际落地为 `investments`） | 📋 |
| `jwt_revocations` | P0 安全加固（migration 009） | ✅ |
| `cashflow_forecasts` | Phase 2 现金流预测 | 📋 |
| `financial_health_scores` | Phase 3 财务健康度 | 📋 |

这些表尚未实现，规划详见 [FEATURES.md「功能现状」](../product/FEATURES.md)。

---

## 5. ER 关系图（精简版）

```
users ─┬─ invite_codes (created_by → SET NULL)
       ├─ categories (UNIQUE user_id+name+type)
       ├─ accounts (UNIQUE user_id+name)
       ├─ transactions ─┬─ categories (→ SET NULL)
       │                ├─ accounts (account_id, SOURCE)
       │                └─ accounts (target_account_id, SOURCE)
       ├─ budgets
       ├─ ai_conversations
       ├─ ai_memories
       ├─ subscriptions ─┬─ categories
       │                └─ accounts
       ├─ financial_goals ── goal_progress (CASCADE)
       ├─ asset_snapshots ── accounts
       ├─ investments ── accounts (UNIQUE user_id+account_id+code)
       ├─ ai_parse_filters (预筛记录；无 FK，按 user_id 隔离)
       ├─ recurring_patterns
       ├─ app_logs
       ├─ notification_rules (created_by)
       └─ (users.token_version：JWT O(1) 撤销，无独立表)
investment_quotes (全局行情，按 code 共享，无 user_id)
settings (全局) ──── user_settings (PK: user_id+key, CASCADE)
```

---

## 6. 关键查询模式

### 6.1 月度统计
```sql
SELECT type, SUM(amount) AS total_cents
FROM transactions
WHERE user_id = ?
  AND status = 'confirmed'
  AND type IN ('expense', 'income')
  AND date BETWEEN ? AND ?
  AND deleted_at IS NULL
GROUP BY type;
```
**索引**：`idx_transactions_stats (user_id, type, date) WHERE status='confirmed' AND deleted_at IS NULL`

### 6.2 分类排行
```sql
SELECT c.name, c.icon, SUM(t.amount) AS total_cents, COUNT(*) AS cnt
FROM transactions t
JOIN categories c ON t.category_id = c.id
WHERE t.user_id = ? AND t.status = 'confirmed' AND t.type = 'expense'
  AND t.date BETWEEN ? AND ? AND t.deleted_at IS NULL
GROUP BY t.category_id ORDER BY total_cents DESC;
```
**索引**：`idx_transactions_category_stats (user_id, category_id, date) WHERE status='confirmed' AND deleted_at IS NULL AND type='expense'`

### 6.3 账户余额（**单条聚合**，已修复 N+1）
```sql
SELECT
  a.id, a.name,
  a.initial_balance
    + COALESCE(SUM(CASE WHEN t.type='income' THEN t.amount ELSE 0 END), 0)
    - COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount ELSE 0 END), 0)
    + COALESCE(SUM(CASE WHEN t.type='transfer' AND t.target_account_id=a.id THEN t.amount ELSE 0 END), 0)
    - COALESCE(SUM(CASE WHEN t.type='transfer' AND t.account_id=a.id THEN t.amount ELSE 0 END), 0)
  AS current_balance_cents
FROM accounts a
LEFT JOIN transactions t ON (t.account_id = a.id OR t.target_account_id = a.id)
  AND t.user_id = a.user_id
  AND t.status = 'confirmed'
  AND t.deleted_at IS NULL
  AND t.date <= ?
WHERE a.user_id = ? AND a.is_active = 1
GROUP BY a.id;
```

### 6.4 预算使用情况
```sql
SELECT b.id, COALESCE(c.name, '总预算') AS category_name,
  b.amount AS budget_cents,
  (SELECT COALESCE(SUM(amount), 0) FROM transactions
   WHERE user_id = b.user_id AND type = 'expense' AND status = 'confirmed'
     AND (b.category_id = 0 OR category_id = b.category_id)
     AND date BETWEEN ? AND ? AND deleted_at IS NULL) AS spent_cents
FROM budgets b
LEFT JOIN categories c ON b.category_id = c.id
WHERE b.user_id = ? AND b.year = ? AND (b.month = ? OR b.month = 0);
```

---

## 7. 索引策略

| 原则 | 说明 |
|------|------|
| 高频查询覆盖 | 复合索引 + partial WHERE 命中常用查询 |
| 列顺序 | 高选择性在前（如 `user_id, type, date`） |
| 单列索引 | 仅在确实需要时建，避免冗余（P0 已清理 4 个冗余单列索引） |
| 命名 | `idx_<表名>_<字段>` |

**已优化索引**（migration 003）：
- `idx_transactions_stats` 覆盖统计/预算/趋势
- `idx_transactions_category_stats` 覆盖 by-category
- `idx_transactions_list` 优化列表排序（`DESC, DESC`）
- `idx_ai_conversations_session_user` 覆盖会话查询

---

## 8. 数据迁移规范

### 8.1 命名
```ts
export const migrationNNN = `...`;  // NNN 三位数字
```

### 8.2 规则
1. **只增不改**：禁止修改已应用的 migration
2. **事务内执行**：每个 migration 包在 `db.transaction()` 中
3. **幂等**：使用 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`
4. **新表**：独立文件 `migrationNNN_<name>.sql` 风格（当前集中于 schema.ts，可后续拆分）
5. **schema 变更**：用 `ALTER TABLE ADD COLUMN`，默认值保证向后兼容
6. **外键策略**：新表必须显式声明 `ON DELETE`（CASCADE / SET NULL）

### 8.3 seed 数据
```sql
INSERT OR IGNORE INTO settings (key, value) VALUES (...);
```
默认分类/账户为**用户注册时事务内生成**（不是全局 seed）。

---

## 9. 当前 migration 清单

| 版本 | 名称 | 内容 |
|------|------|------|
| 001 | initial_schema | users / invite_codes / categories / accounts / **transactions** / budgets / ai_conversations / settings / user_settings |
| 002 | ai_parse_logs | AI 解析质量日志 |
| 003 | stats_indexes | 4 个 partial index |
| 004 | ai_memories | AI 全局记忆 |
| 005 | subscriptions | 订阅管理 |
| 006 | app_logs | 应用运行日志 |
| 007 | notification_rules | 通知规则版本管理 |
| 008 | financial_workstation | 资产快照 + 目标 + 周期模式 + accounts 扩展 |
| **009** | **jwt_token_version** | `users.token_version`，JWT O(1) 撤销（P0 安全加固） |
| **010** | **cleanup_redundant_indexes** | 删 4 个冗余单列索引 + 加 subscriptions partial index |
| **011** | **app_updates** | App 自托管更新表（APK 版本分发） |
| **012** | **parse_filter_and_landing**（生产库旧名 `parse_landing_tracking`） | `transactions.parse_log_id` + 新建 `ai_parse_filters` 表（预筛记录） |
| **013** | **asset_snapshot_position** | `asset_snapshots` 加 `quantity` / `total_invested` + `(user_id, snapshot_date DESC)` 索引 |
| **014** | **investments_and_quotes** | 新建 `investments`（持仓）+ `investment_quotes`（行情历史） |
| **015** | **ai_parse_filters_backfill** | 幂等补建 `ai_parse_filters`（修生产库缺表，见下 §10） |
| **016** | **drop_holding_cost_basis** | 删三列冗余/误导性字段 + 加 `accounts.invested_total`（见下 §10.5） |
| **017** | **account_balance_single_source** | 账户余额归一：加 `accounts.balance` / `balance_as_of_txn_id`（见下 §12） |
| **018** | **app_updates_version_code_unique** | `app_updates.version_code` 唯一索引：先去重（优先留 `is_active=1` / 最大 id）再建 `UNIQUE INDEX`（幂等） |
| **019** | **ai_parse_input_context** | `ai_parse_logs` 加 channel/source_package/received_at/hints；`ai_parse_filters` 加 channel/source_package（解析入参上下文留档，见 §13.1） |
| **020** | **notification_rules_content_hash** | `notification_rules` 加 `content_hash`；`version` 先去重再建 UNIQUE，`content_hash` 建 UNIQUE（ETag 绑内容，见 §13.2） |
| **021** | **client_filter_stats** | 新建 `client_filter_stats` / `client_filter_totals`（客户端拦截计数上报，见 §13.3） |
| **022** | **ai_failure_observability** | `ai_parse_logs` 加 `failure_code` / `attempts`（AI 失败可观测 + 服务端重试计数，见 §13.4） |
| **023** | **admin_unparsed_triage** | 新建 `admin_unparsed_triage`（「不确定」人工裁决记录 / 规则候选池，见 §13.5） |
| **024** | **client_capture_samples** | 新建 `client_capture_samples`（客户端拦截内容采样，30 天保留，见 [API.md 附录 C §11.4](API.md)） |

> ⚠️ migration 012 曾被原地改写：早期版本重建过 `ai_parse_logs`（放宽 `status` CHECK 加 `filtered`），
> 并被误应用到**生产库**（记录名 `parse_landing_tracking`）。当前代码里 012 是「新建 `ai_parse_filters`」版，
> 但生产库里 012 已标 applied 不会重跑 ⇒ `ai_parse_filters` 在生产库缺失。migration 015 幂等补建这张表。

---

## 10. 资产工作台数据模型（migration 012–016）

> 这块是「证券/资产工作台」的存储层。核心原则：**资产数据不从流水回算**——
> 线上 551/553 笔交易没有 `account_id`，回算余额必然错，所以一切走手动快照 + 持仓估值。

### 10.1 asset_snapshots（只记现金）

```
asset_snapshots (account_id, snapshot_date, balance, source)
```

**`balance` = 该账户的现金余额。** 理财账户的持仓市值不在这里，由 `investments` + 行情算。

- 每日采样，`UNIQUE(user_id, account_id, snapshot_date)` + UPSERT → **漏几天随时补**
- 停用账户（软删）的快照不参与读模型（`readSnapshots` 里 `a.is_active = 1`）——
  否则它最后一笔现金永远留在净资产里，还会让「日变动」因覆盖数永不相等而恒为 null

**口径（`lib/portfolio.ts` 守住，均有测试）**：
- **账户总价值 = 持仓市值 + 现金**（用户原话：「股数×单价 + 余额」）
- 无持仓账户：总价值 = 现金
- 行情缺失：账户总价值 `null`；**该账户的现金仍计入净资产**，但整体标 `netWorthComplete=false`
  → UI 显示「≥¥X（N 个账户待取价）」，不把下界当精确值
- 有总投入但没配持仓 → `holdingsPending=true`，浮盈 `null`（未配置 ≠ 亏损）
- 净值曲线拆「持仓市值 / 现金」两条

**「有没有余额读数」有两个判据，别混**：

| 字段 | 回答的问题 | 017 后的注意 |
|------|-----------|-------------|
| `empty`（旧，保留） | 有没有写过 `asset_snapshots` 行 | 只回答「有没有历史采样」。余额真源已是 `accounts.balance`，新增账单实时改它、**不写快照行** |
| `hasReadings` | 有没有余额读数 | 任一活跃账户**有快照行**、**余额非 0**、**或持仓能估值**（市值本身就是读数） |

> 曾用 `empty` 当开关，于是**零快照但余额已记上**的用户回落到另一个口径
> （Σ `accounts.balance`，不含持仓市值），净资产 ¥114,170 显示成 ¥28,000。判据已移进 module。

**资产构成也由 module 给（`assetComposition`）**：按 `asset_type` 分组、用**账户总价值**
（不是现金）、`percent` 的分母是**正资产合计**、三态空态互斥：

| `state` | 含义 | UI |
|---------|------|-----|
| `ok` | 有读数且有正资产 | 画构成条 |
| `no_readings` | **真的什么都没有**：无快照行、余额全 0、也没有可估值的持仓 | 「还没有记过余额」 |
| `no_positive_assets` | 有读数但没有正资产（全 0 或全是负债） | **不得**说成「还没记过」 |

不变式：`rows.length > 0 ⟺ state === 'ok'`（挂账已估值持仓时不得报 `no_readings`，
否则「还没记过余额」与一条 ¥86,170 的构成条同时出现，自相矛盾）。

> 构成与占比只在服务端计算，客户端不重算。负债块独立于资产行：纯负债用户也必须显示欠款金额。
> 原因：份额按标的记在 `investments.quantity`；总投入是**账户属性**（只在存/取钱时变，
> 不是每日读数），搬到 `accounts.invested_total`。留在快照里会导致
> 「改一次总投入得伪造一条带日期的快照」，而且同一份数据有两个写入口。

### 10.2 investments（migration 014，持仓，低频手填）

```
id, user_id, account_id,
code            规范化代码：sh518880 / sz159937 / hf_xau
name, market    sh | sz | hk | us | hf
kind            etf | stock | fund | gold_gram（默认 etf）
quantity        REAL   份额/股数；gold_gram 为克数
note, is_active, created_at, updated_at
UNIQUE(user_id, account_id, code)
```

- **单只不记成本、不算盈亏**（用户要求「投入不要针对单只持仓股，计算总投入就可以」）：
  只有 代码 / 名称 / 数量，盈亏只在账户级出一个数。
- **市值口径**：证券为 `数量 × 现价`；`gold_gram` 的数量单位是克，行情 `hf_XAU` 是美元/金衡盎司，
  估值时先按 1 金衡盎司 = 31.1034768 克换算，再乘汇率与现价（`lib/holdings.ts`）。

### 10.3 investment_quotes（migration 014，行情，高频系统抓）

```
id, code, name,
price       REAL   现价
prev_close, change_rate
quote_date  TEXT   行情自带日期（非交易日停在上一交易日）
quoted_at   TEXT   行情自带时间戳
source      默认 'tencent'
created_at
UNIQUE(code, quote_date, quoted_at)   同一时刻重复抓取直接忽略
```

- 估值由 `investments × investment_quotes` 实时算出，**不再手填市值**。
- 保留 `quote_date`（行情自带）与 `created_at`（抓取时刻）两列：非交易日跑定时任务时两者不同，
  用 `quote_date` 当快照日期天然去重，不会造出「今天价格很新鲜」的假象。
- 失败**不写**任何行情（写一条错价比不写更危险），只记日志等下次重试。

### 10.4 ai_parse_filters（migration 012 新建 / 015 补建）

「这次没调用模型」是一个独立事件，单独记一张表，不去污染 `ai_parse_logs.status`
（线上 1419 条日志里 759 条即 53% 是被规则挡下的纯噪声，混进去「空结果率」就废了）。

```
id, user_id, raw_input, cleaned_input,
stage         inbound（调模型前挡下）| outbound（模型给了结果后判定为噪声）
tier          INTEGER  classifyNotification 档位：0=命中噪声 … 4=无任何信号
reasons       TEXT     JSON 数组
duration_ms   INTEGER  判定耗时（分流是纯字符串匹配，应 <1ms）
channel       TEXT     （019 加）入口归因：nls|sms|a11y|manual；老行为 NULL
source_package TEXT    （019 加）来源应用包名；老行为 NULL
created_at
索引：(user_id) / (stage) / (created_at)
```

> **为什么有 migration 015**：012 被改写过，生产库里记的是「重建 ai_parse_logs」的旧版，
> 这张 `ai_parse_filters` 从未在生产库落地；012 已标 applied 不会重跑。015 用全 `IF NOT EXISTS`
> 幂等补建此表 + 三个索引，**不动** 012 历史、不重建任何已有表、不改 `schema_migrations` 既有记录。
> 已对生产库只读快照实跑验证：幂等、列结构与索引均正确。

### 10.5 投资列归属整理（migration 016）

```
accounts.invested_total   INTEGER  账户级总投入（分），仅理财账户用。只在存/取钱时改
-- 删除：
investments.cost_basis           单只成本（单只不再算盈亏）
asset_snapshots.quantity         份额已按标的记在 investments
asset_snapshots.total_invested   总投入搬到 accounts
```

- **为什么总投入是账户属性**：它只在存/取钱时变，不是每日读数。放快照里会导致
  「改一次总投入得伪造一条带日期的快照」；而且同一份数据出现两个写入口。
- **为什么单只成本必须删**：留着它就会有人算单只盈亏。单只浮盈（市值 − 单只成本）
  与账户级浮盈（总价值 − 总投入，含现金）天然不同，同屏显示会符号打架。
- **安全前提**：三列在应用时都没有真实数据（`investments` 的 `is_active=1` 为 0 行、
  `asset_snapshots` 为 0 行）；无索引/视图/触发器依赖；`DROP COLUMN` 在事务里，
  中途失败整体回滚（已在生产库副本上实测）。写入路径见 §10.6。

### 10.6 唯一写入路径（避免同一列被两个语义写）

| 数据 | 谁写 | 接口 |
|---|---|---|
| 现金 | `accounts.balance`（017 起唯一真源）：有归属账单实时加减 + 手填覆盖 | `PUT /api/assets/snapshots`、`PUT /api/accounts/:id`（`current_balance`） |
| 份额 | 用户手填（低频，加/减仓） | `POST/PATCH /api/investments` |
| 总投入 | 用户手填（只在存/取钱时） | `PUT /api/assets/accounts/:id` |
| 行情 | **三个写者**，实现统一在 `lib/quote-acquisition.ts`：① 定时任务每 15 分钟检查一次（`QUOTE_REFRESH_MINUTES` 可调）、**按市场分别判断时段**；② 手动刷新（绕过门禁）；③ 新增持仓后自动取价（绕过门禁） | `scheduler.ts` + `POST /api/investments/quotes/refresh` |
| 汇率 | 同一 module，**走主源腾讯 → ECB 兜底**，落库时带**真实来源**（`investment_quotes.source`）；主循环内按 `FX_REFRESH_MINUTES`（默认 6 小时）节流；另有一个后台自愈补齐（**先同步盖 60s cooldown 时间戳**，窗口覆盖最坏超时，因此无需 single-flight） | 同上 + `GET /api/investments` |

> ⚠️ 行情的**失败事实**只在 quote-acquisition 里判定（`reachable` / `unknown` / `degraded`），
> **不要写进路由或调度器**：那里只决定「怎么处置」——手动刷新回逐码明细、
> 定时任务记日志、自动取价吞掉不阻塞写入。三个入口必须共享同一套事实。

> ⚠️ 行情抓取**必须挂在 `runScheduledTasks` 里**：否则 `investment_quotes` 不会更新、
> 持仓永远「未取到价」、账户总价值算不出。
> 回归测试见 `tests/lib/scheduler-quotes.test.ts`。
>
> 余额只有两个写入实现，都在 `lib/account-balance.ts`（`applyTxn` / `setManualBalance`），
> **路由里没有直接推进基线的 SQL**。该模块自己包事务：独立调用时自成事务，
> 被路由的 `db.transaction` 包住时退化成 SAVEPOINT 随外层一起回滚
> （better-sqlite3 的嵌套语义）。
>
> ⚠️ `asset_snapshots` 表**保留不动**：它是历史曲线的唯一数据源，
> 被 `GET /api/assets/portfolio` 与 `PUT /api/assets/snapshots` 活跃读写。
>

## 11. 行情抓取时段（按市场）

A股 / 港股 / 美股 的开市时间**完全不同**，所以门禁必须按市场算——
只判断「是不是 A 股盘中」会让港股收盘价和美股永远抓不到。

| 市场 | 当地 | **北京时间** | 代码前缀 |
|---|---|---|---|
| A股 | 9:30-11:30 / 13:00-15:00 | 同左 | `sh` `sz` `bj` |
| 港股 | 9:30-12:00 / 13:00-16:00 | 同左（**比 A 股晚 1 小时收盘**） | `hk` |
| 美股 | 9:30-16:00 ET | **21:30-04:00**（夏令时）/ 22:30-05:00（冬令时） | `us` `hf_` |

实测各时刻是否抓（北京）：

```
北京     A股    港股    美股
10:00    ✅     ✅      —
15:20    ✅     ✅      —      ← A股收盘捕获；港股还在交易
16:20     —     ✅      —      ← 港股收盘捕获
22:00     —      —     ✅      ← 美股盘中
02:00     —      —     ✅
```

美股跨午夜，窗口用「21:25 到次日 05:40」的宽窗口覆盖夏令时/冬令时；
多抓的那段拿到的是上一交易日收盘价，有 `UNIQUE(code, quote_date, quoted_at)`
去重，不会写脏数据。

### 两个必须注意的坑

**① 时区**：判断必须用**北京时间**，不能用 `now.getHours()`。
容器通常跑在 UTC，用本地时间会让门禁整体错 8 小时——北京盘中（UTC 02:00）
被判成「非交易时段」，北京夜里反而去抓。`beijingNow()` / `beijingDate()`
负责换算，中国不实行夏令时所以固定 UTC+8 是对的。

**② 节假日**：不维护交易日历（要年年更新，还挡不住台风临时休市），
而是**从数据推断**——盘中去抓一次，如果行情自带的日期**不是今天**，
说明该市场今天没开市，当日不再抓。只在「开盘够久之后」才下这个结论
（刚开盘拿到的可能还是上一交易日的日期）。

---

## 12. 账户余额模型（migration 017）

余额有且只有一个真源：**`accounts.balance`**。它由两条路径共同维护，
两条的实现**全部在 `lib/account-balance.ts` 内**，路由层不允许出现推进基线的 SQL：

| 路径 | 行为 | 实现 |
|---|---|---|
| 有归属的账单增删改 | **增量加减** | `applyTxn()` |
| 手填修正（账户 PUT / 资产快照 PUT） | **覆盖** + 无条件推进基线 | `setManualBalance()` |

> 这两条**不是一回事**（增量 vs 覆盖），也**不要合并**成一个函数。
> 曾存在的第三条（采样，旧客户端 `POST /assets/snapshot`）已于 2026-10 删除，
> 理由与它留下的教训见 §10.6。删除后本表就是全部。

**停用账户不写**：`setManualBalance` 校验 `is_active`，停用则抛
`BalanceWriteRejected('inactive')`，路由转 `400 / 2001`。
两条写入口同生共死（此前 `PUT /assets/snapshots` 拒、`PUT /api/accounts/:id` 却照写）。
理由：停用账户不在任何读模型（`is_active=1` 才进），写余额 = 写进一个不被读的地方，
且基准线被推进后，将来恢复账户时那之间的账单加减会被静默跳过。
改余额失败时一个字节都不写（余额、基线、快照凭证同生共死）。

判据是「**本次请求结束后**账户是否活跃」，不是库里旧值（`setManualBalance` 的
`requireActive`）：因此 `{ current_balance, is_active: 0 }` 会被整单拒绝，而
`{ current_balance, is_active: 1 }` 允许恢复+填余额一次完成。

> ⚠️ **`applyTxn` 不加 `is_active` 守卫**（审查 MAJOR-A）。它正负两向都走：
> 正向记账在路由层已查 `is_active=1`；而**撤销**（删账单 / 还原 / 改金额）
> 必须对停用账户生效——否则「建账单时账户活跃 → 删账户 → 删账单 → 还原账户」
> 会永久少一笔（`applied` 返回值全仓无人消费 ⇒ 完全静默）。
>
> `applyTxn` 只按归属（`user_id`）过滤。跳过停用账户的守卫在
> `scheduler.ts` 挑到期订阅那一步（正向），且跳过时打 `warn` 并**不推进**
> `next_payment_date`，还原账户后下个周期会补记恰好一期。

**日期口径**：余额快照的 `snapshot_date` 与上面两条路径的「今天」都用
**北京时间**（`lib/date.ts` 的 `today()`），不是 UTC。见 §1.2。

**不变量**

```
balance == 上次手填的值 + 基准线之后新建的有归属流水的增减
```

**基准线 `accounts.balance_as_of_txn_id`**：手填时记下当前 `MAX(transactions.id)`，
只有 `id > 基准线` 的账单参与加减。

为什么用流水 id 而不是日期或时间戳：

- **日期 + `<=`**：手填当天下午记的账单（业务日期就是今天）会被判成「已含」而永久跳过，
  直接推翻「我改了余额，后续有新账单余额跟着变」。
- **`created_at` 时间戳**：同一秒内无法区分先后，`<` / `<=` 各错一边。
- **自增 id**：单调、无精度问题，且与业务日期解耦——补录昨天的账也会影响当前余额。

**没有归属就不动账户**：551/553 笔历史流水没有 `account_id`，`deltasFor()` 对它们返回空数组，
旧客户端（从不传 `account_id`）行为完全不变。

**迁移回填**

| 账户情况 | balance | 基准线 |
|---|---|---|
| 有手填快照 | 快照值 + 快照**之后**新建的有归属流水 | 快照写入前已存在的 `MAX(id)` |
| 无手填快照 | `initial_balance` + **全部**有归属流水（重放） | `0` |

> ⚠️ 判据是 `EXISTS(asset_snapshots)`，不能用 `balance_as_of_txn_id = 0`——
> 后者会把「有快照但该用户一笔账都没记过」的账户误判为无快照，用 `initial_balance`
> 覆盖掉快照值。

---

## 13. 解析链路留档与客户端上报（migration 019–021）

### 13.1 解析入参上下文（019）

`ai_parse_logs` 追加四列（**全部可空**，老行 NULL = 「无入口归因」这个事实）：

| 列 | 用途 |
|---|---|
| `channel` | 入口：`nls`｜`sms`｜`a11y`｜`manual` |
| `source_package` | 来源 App 包名（友好名由 `rules.source_mapping` 派生，**不重复存**） |
| `received_at` | 通知到达时刻（带时区偏移）；服务端取它的**北京日期**作为该请求的「今天」 |
| `hints` | 客户端本地正则候选（JSON 串）。⚠️ **只留档、不进 prompt**（进 prompt 会让模型抄 hint、绕过金额佐证） |

`ai_parse_filters` 同步加 `channel` / `source_package`，供 §13.3 的上报按同一维度对齐。

### 13.2 通知规则的「内容 hash」（020）

内容真源是仓库文件 `server/config/rules.json`（见 [ARCHITECTURE.md §3.7](ARCHITECTURE.md)），
DB 只是发布载体：`notification_rules.content_hash` = 发布载荷（**剔除 `testcases`、含代码派生的
`precheck`**）的 canonical JSON sha256，`GET /api/config/notification-rules` 的
**ETag 就用它**。这样「内容变了忘 bump version」不再可能让客户端永远 304。
`version` 与 `content_hash` 都建了 UNIQUE（020 先按 version 去重再建索引，避免老库重复行导致启动失败）。

### 13.3 客户端拦截计数（021）

| 表 | 粒度 | 说明 |
|---|---|---|
| `client_filter_stats` | (user, client_version, **channel**, window_start, window_end, rule_id) | 命中数 `hits`；**上报是覆盖不是累加**（幂等重试安全） |
| `client_filter_totals` | (user, client_version, channel, window_start, window_end) | `notifications` / `blocked`（拦截率的分母） |

- `channel` **非空且进唯一键**：SQLite 唯一索引里 NULL 互不相等，允许 NULL 会让重复上报变成多行。
- 窗口无时区串按**北京时间**解释，存储统一 **UTC** `YYYY-MM-DD HH:MM:SS`。
- `rule_id` 命名空间只有两个：`precheck.*`（命中服务端下发判据，**可比**）与
  `client_only.*`（客户端独有，服务端**无对应**，不参与误杀率比较）。
- ⚠️ 这张表是**聚合计数**，与 `ai_parse_filters`（逐条事件）是两回事，**刻意不合并**：
  合并会让「服务端挡掉 53%」这个口径不可比。

### 13.4 AI 失败可观测与重试计数（022）

客户端把「解析失败 → 落用户待审列表」收紧为「失败即不打扰用户」后，**用户视野里再无失败**，
「AI 挂了」只剩服务端指标能发现。`ai_parse_logs` 追加两列（**可空**；NULL = 未归类/未重试，
不设 DEFAULT 伪造）：

| 列 | 用途 |
|---|---|
| `failure_code` | 失败类型枚举（真源 `server/src/lib/ai-failure.ts`）。**NULL = 本次没有失败** |
| `attempts` | 本次实际调了几次模型（服务端同步重试；1 = 没重试） |

**关键口径：「判非账」不是失败。** `status='empty'` 且 `failure_code IS NULL` = AI 回了 `[]`（明确判非账）。
旧统计把 `empty` 算进「非成功」，把「AI 正确回答『这不是账』」当故障 —— 真正的失败率被这种噪声活埋（022 修正）。

枚举含两类「非 AI」失败，但同样要可见（否则就是黑洞）：`input_empty` / `input_too_long`
（`input` 空 / 超长）。长度上限：一般渠道 3000，**a11y 放宽到 8000**且超长头部截断（截断是降级、不置 failure_code）。

**重试责任在服务端**（原因：客户端拿不到上游可观测性；且失败后已不打扰用户）。
瞬时故障重试 1 次，**单次超时 30s × 2 + 退避 ≈ 61s < 客户端 90s HTTP 超时**；
401/KeyMissing/4xx 不重试。策略判据（只看错误类型/HTTP 状态码，**不看文案**）在 `lib/ai-failure.ts`，
有单测逐条锁定；路由层的落库/重试行为在 `tests/routes/ai-parse-retry.test.ts`。
管理面板聚合（`GET /api/admin/ai-parse-stats` 的 `unavailable_rate` / `by_failure_code` / `by_channel` / `retry_rescued`）
见 [API.md 附录 C §9](API.md)。

### 13.5 「不确定」人工裁决记录（023）

产品决策（2026-10）后，客户端把 AI 失败移出用户视野 → 失败只剩服务端留痕。
[ARCHITECTURE.md §3.9](ARCHITECTURE.md) 的 P1/P2 把它们集中成可查 + 可裁决面：

```
admin_unparsed_triage (id, parse_log_id → ai_parse_logs(id), action, reason, admin_id → users(id), created_at)
  action ∈ mark_bill | mark_not_bill | mark_rule_missing
  UNIQUE(parse_log_id, admin_id, action)
```

- **机器事实与人工意见分开存**：本表**绝不改 `ai_parse_logs`**、**绝不写 `transactions`**
  （不绕过「未确认不得声称已记」）。`mark_not_bill` / `mark_rule_missing` 同时充当
  **规则/语料候选池**（只落库待人工整理，最终改动仍走 `rules.json` 发布流程）。
- **幂等**：同 (parse_log_id, admin_id, action) 重复提交 = 成功且不新增行；
  同 log 不同 action **允许**（改判留历史），**当前态取最新一行**（`id` 最大），历史不删。
- **保留**：被本表引用的 `ai_parse_logs` 行不参与 90 天日志清理。
- **窗口/渠道的定义在 `ai_parse_logs`**：本表只补「人工意见」，不冗余存 `channel`/`failure_code`。
- ⚠️ **FK 与删用户**：`purgeUserData` 必须先清本表（挂在该用户解析行上的 + 该用户作为 admin 留下的），
  否则外键约束会让「有裁决记录的用户」删不掉（见 `routes/admin.ts`）。

P3（回推客户端「待确认」）**产品决策不做**；重跑 AI / 改判判非账 / 在线编辑判据也都不做。
