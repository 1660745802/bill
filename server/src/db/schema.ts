/**
 * 数据库 Schema 定义
 * 所有建表语句集中管理，通过 migration 机制执行
 */

/** Migration 001: 初始 Schema */
export const migration001 = `
-- 用户表
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    nickname TEXT,
    role TEXT DEFAULT 'user' CHECK(role IN ('admin', 'user')),
    is_active INTEGER DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 邀请码表
CREATE TABLE IF NOT EXISTS invite_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    max_uses INTEGER DEFAULT 1,
    used_count INTEGER DEFAULT 0,
    created_by INTEGER REFERENCES users(id),
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 分类表
CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('expense', 'income')),
    icon TEXT DEFAULT '📦',
    parent_id INTEGER REFERENCES categories(id),
    sort_order INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    UNIQUE(user_id, name, type)
);

-- 账户表
CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    type TEXT DEFAULT 'other' CHECK(type IN ('cash', 'wechat', 'alipay', 'bank', 'credit', 'other')),
    icon TEXT DEFAULT '💳',
    initial_balance INTEGER DEFAULT 0,
    sort_order INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    UNIQUE(user_id, name)
);

-- 交易记录表（核心）
CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    type TEXT NOT NULL CHECK(type IN ('expense', 'income', 'transfer')),
    amount INTEGER NOT NULL CHECK(amount > 0),
    category_id INTEGER REFERENCES categories(id),
    account_id INTEGER REFERENCES accounts(id),
    target_account_id INTEGER REFERENCES accounts(id),
    description TEXT,
    date TEXT NOT NULL,
    time TEXT,
    tags TEXT DEFAULT '[]',
    source TEXT DEFAULT 'manual' CHECK(source IN ('manual', 'ai', 'import_csv', 'app_notification', 'ocr', 'subscription')),
    source_detail TEXT,
    client_id TEXT,
    client_type TEXT DEFAULT 'web' CHECK(client_type IN ('web', 'app_android', 'app_ios', 'import_script')),
    client_created_at TEXT,
    status TEXT DEFAULT 'confirmed' CHECK(status IN ('confirmed', 'pending')),
    ai_raw_input TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_client_id ON transactions(user_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date);
CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_transactions_deleted ON transactions(deleted_at);

-- 预算表（P1，提前建好）
CREATE TABLE IF NOT EXISTS budgets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    category_id INTEGER NOT NULL DEFAULT 0,
    amount INTEGER NOT NULL CHECK(amount > 0),
    period TEXT DEFAULT 'monthly' CHECK(period IN ('monthly', 'yearly')),
    year INTEGER NOT NULL,
    month INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, category_id, year, month)
);

-- AI 对话记录表（P1，提前建好）
CREATE TABLE IF NOT EXISTS ai_conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    session_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL,
    metadata TEXT DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_conversations_user ON ai_conversations(user_id);
CREATE INDEX IF NOT EXISTS idx_ai_conversations_session ON ai_conversations(session_id);

-- 全局设置表
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 用户级设置表
CREATE TABLE IF NOT EXISTS user_settings (
    user_id INTEGER NOT NULL REFERENCES users(id),
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, key)
);

-- 数据库版本表
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`

/** Migration 002: AI Parse Logs */
export const migration002 = `
CREATE TABLE IF NOT EXISTS ai_parse_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    raw_input TEXT NOT NULL,
    cleaned_input TEXT,
    ai_response TEXT,
    parsed_items TEXT,
    final_items TEXT,
    status TEXT NOT NULL CHECK(status IN ('success', 'empty', 'error', 'timeout')),
    error_message TEXT,
    duration_ms INTEGER,
    user_modified INTEGER DEFAULT 0,
    modification_detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_parse_logs_user ON ai_parse_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_ai_parse_logs_status ON ai_parse_logs(status);
CREATE INDEX IF NOT EXISTS idx_ai_parse_logs_created ON ai_parse_logs(created_at);
`

/** Migration 003: 统计查询性能优化索引 */
export const migration003 = `
-- 核心复合索引：覆盖统计/预算/趋势等高频查询
-- 查询模式: WHERE user_id=? AND type=? AND status='confirmed' AND deleted_at IS NULL AND date BETWEEN ? AND ?
CREATE INDEX IF NOT EXISTS idx_transactions_stats
  ON transactions(user_id, type, date)
  WHERE status = 'confirmed' AND deleted_at IS NULL;

-- 分类统计索引：by-category 查询 GROUP BY category_id
CREATE INDEX IF NOT EXISTS idx_transactions_category_stats
  ON transactions(user_id, category_id, date)
  WHERE status = 'confirmed' AND deleted_at IS NULL AND type = 'expense';

-- 交易列表排序优化：ORDER BY date DESC, created_at DESC
CREATE INDEX IF NOT EXISTS idx_transactions_list
  ON transactions(user_id, date DESC, created_at DESC)
  WHERE status = 'confirmed' AND deleted_at IS NULL;

-- AI 对话查询优化
CREATE INDEX IF NOT EXISTS idx_ai_conversations_session_user
  ON ai_conversations(user_id, session_id, created_at);
`

/** Migration 004: AI 记忆表 */
export const migration004 = `
-- AI 全局记忆表
CREATE TABLE IF NOT EXISTS ai_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    content TEXT NOT NULL,
    category TEXT DEFAULT 'preference' CHECK(category IN ('preference', 'habit', 'rule', 'context')),
    source TEXT DEFAULT 'manual' CHECK(source IN ('manual', 'ai_suggested')),
    source_detail TEXT,
    is_active INTEGER DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_memories_user_active ON ai_memories(user_id, is_active);
`

/** Migration 005: 订阅管理表 */
export const migration005 = `
CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount > 0),
    cycle TEXT NOT NULL CHECK(cycle IN ('monthly', 'quarterly', 'yearly')),
    category_id INTEGER REFERENCES categories(id),
    account_id INTEGER REFERENCES accounts(id),
    start_date TEXT NOT NULL,
    next_payment_date TEXT,
    reminder_days INTEGER DEFAULT 3,
    auto_record INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'cancelled')),
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_subscriptions_next ON subscriptions(user_id, next_payment_date);
`

/** Migration 006: 应用日志表 */
export const migration006 = `
CREATE TABLE IF NOT EXISTS app_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL CHECK(level IN ('info', 'warn', 'error')),
    module TEXT NOT NULL,
    message TEXT NOT NULL,
    data TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_app_logs_level ON app_logs(level);
CREATE INDEX IF NOT EXISTS idx_app_logs_module ON app_logs(module);
CREATE INDEX IF NOT EXISTS idx_app_logs_created ON app_logs(created_at);
`

/** Migration 008: 财务工作台 - 资产全景 + 财务目标 */
export const migration008 = `
-- 扩展 accounts 表：资产类型、信用卡信息
ALTER TABLE accounts ADD COLUMN asset_type TEXT DEFAULT 'liquid';
ALTER TABLE accounts ADD COLUMN currency TEXT DEFAULT 'CNY';
ALTER TABLE accounts ADD COLUMN credit_limit INTEGER DEFAULT 0;
ALTER TABLE accounts ADD COLUMN billing_day INTEGER DEFAULT 0;
ALTER TABLE accounts ADD COLUMN due_day INTEGER DEFAULT 0;
ALTER TABLE accounts ADD COLUMN note TEXT;

-- 资产快照表：月度记录各账户余额，用于生成净资产趋势
CREATE TABLE IF NOT EXISTS asset_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    balance INTEGER NOT NULL,
    snapshot_date TEXT NOT NULL,
    source TEXT DEFAULT 'auto' CHECK(source IN ('auto', 'manual')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, account_id, snapshot_date)
);
CREATE INDEX IF NOT EXISTS idx_asset_snapshots_user_date ON asset_snapshots(user_id, snapshot_date);

-- 周期性收支模式表：AI 识别或手动标记的固定收支
CREATE TABLE IF NOT EXISTS recurring_patterns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
    amount INTEGER NOT NULL CHECK(amount > 0),
    frequency TEXT NOT NULL CHECK(frequency IN ('monthly', 'weekly', 'biweekly', 'quarterly', 'yearly')),
    expected_day INTEGER,
    category_id INTEGER REFERENCES categories(id),
    account_id INTEGER REFERENCES accounts(id),
    confidence REAL DEFAULT 1.0,
    is_active INTEGER DEFAULT 1,
    source TEXT DEFAULT 'manual' CHECK(source IN ('manual', 'ai_detected')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_recurring_patterns_user ON recurring_patterns(user_id, is_active);

-- 财务目标表
CREATE TABLE IF NOT EXISTS financial_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('saving', 'debt_payoff', 'investment', 'custom')),
    target_amount INTEGER NOT NULL CHECK(target_amount > 0),
    current_amount INTEGER DEFAULT 0,
    deadline TEXT,
    priority INTEGER DEFAULT 5,
    linked_account_id INTEGER REFERENCES accounts(id),
    monthly_contribution INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'completed', 'paused', 'abandoned')),
    icon TEXT DEFAULT '🎯',
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_financial_goals_user ON financial_goals(user_id, status);

-- 目标进度快照表
CREATE TABLE IF NOT EXISTS goal_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER NOT NULL REFERENCES financial_goals(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    snapshot_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(goal_id, snapshot_date)
);
CREATE INDEX IF NOT EXISTS idx_goal_progress_goal ON goal_progress(goal_id, snapshot_date);
`

/** 默认全局设置数据 */
export const seedSettings = `
INSERT OR IGNORE INTO settings (key, value) VALUES
('ai_base_url', 'https://api.openai.com/v1'),
('ai_api_key', ''),
('ai_model', 'gpt-4o-mini'),
('ai_temperature_parse', '0.1'),
('ai_temperature_chat', '0.7'),
('currency', 'CNY');
`

/** 种子分类定义：`[name, icon, sort_order]`（与 insertDefault*Categories 共用同一份真源） */
export type SeedCategory = readonly [name: string, icon: string, order: number]

/**
 * 默认支出分类。**唯一的真源**——插入与发布期判据断言（ai/criterion-consistency.ts C3/C5）
 * 都读它，不允许任何一方再抄一份分类名。
 */
export const SEED_EXPENSE_CATEGORIES: readonly SeedCategory[] = [
  ['餐饮', '🍜', 1],
  ['交通', '🚗', 2],
  ['购物', '🛒', 3],
  ['住房', '🏠', 4],
  ['娱乐', '🎮', 5],
  ['医疗', '🏥', 6],
  ['教育', '📚', 7],
  ['通讯', '📱', 8],
  ['日用', '🧴', 9],
  ['服饰', '👕', 10],
  ['人情', '🎁', 11],
  ['其他', '📦', 99],
]

/** 默认收入分类（「红包」是**收入分类名**，与噪声词表里的「红包」同形不同义，见设计 §0.4） */
export const SEED_INCOME_CATEGORIES: readonly SeedCategory[] = [
  ['工资', '💰', 1],
  ['奖金', '🎉', 2],
  ['理财', '📈', 3],
  ['兼职', '💼', 4],
  ['红包', '🧧', 5],
  ['退款', '↩️', 6],
  ['其他', '📦', 99],
]

/** 默认支出分类名（判据断言用；只对内置种子表断言，用户自建分类随时会改名） */
export const SEED_EXPENSE_NAMES: readonly string[] = SEED_EXPENSE_CATEGORIES.map((c) => c[0])

/** 默认收入分类名（判据断言用） */
export const SEED_INCOME_NAMES: readonly string[] = SEED_INCOME_CATEGORIES.map((c) => c[0])

/** 为新用户生成默认支出分类（参数化插入） */
export function insertDefaultExpenseCategories(db: any, userId: number): void {
  const stmt = db.prepare(
    'INSERT INTO categories (user_id, name, type, icon, sort_order) VALUES (?, ?, ?, ?, ?)',
  )
  for (const [name, icon, order] of SEED_EXPENSE_CATEGORIES) {
    stmt.run(userId, name, 'expense', icon, order)
  }
}

/** 为新用户生成默认收入分类（参数化插入） */
export function insertDefaultIncomeCategories(db: any, userId: number): void {
  const stmt = db.prepare(
    'INSERT INTO categories (user_id, name, type, icon, sort_order) VALUES (?, ?, ?, ?, ?)',
  )
  for (const [name, icon, order] of SEED_INCOME_CATEGORIES) {
    stmt.run(userId, name, 'income', icon, order)
  }
}

/** 为新用户生成默认账户（参数化插入） */
export function insertDefaultAccounts(db: any, userId: number): void {
  const accounts: [string, string, string, number][] = [
    ['微信', 'wechat', '💚', 1],
    ['支付宝', 'alipay', '🔵', 2],
    ['银行卡', 'bank', '💳', 3],
    ['现金', 'cash', '💵', 4],
  ]
  // balance / balance_as_of_txn_id 也要给值：这两个默认账户是直接 INSERT 的，
  // 绕过 POST /api/accounts，所以这里自己补上（基准线留空 = 期初口径）。
  const stmt = db.prepare(
    `INSERT INTO accounts (user_id, name, type, icon, sort_order, balance, balance_as_of_txn_id)
     VALUES (?, ?, ?, ?, ?, 0, 0)`,
  )
  for (const [name, type, icon, order] of accounts) {
    stmt.run(userId, name, type, icon, order)
  }
}

/** Migration 007: 通知记账规则表 */
export const migration007 = `
CREATE TABLE IF NOT EXISTS notification_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version INTEGER NOT NULL,
    rules TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id),
    is_active INTEGER DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notification_rules_active ON notification_rules(is_active);
CREATE INDEX IF NOT EXISTS idx_notification_rules_version ON notification_rules(version);
`

/** Migration 009: JWT 撤销支持（token_version 单调递增，O(1) 失效） */
export const migration009 = `
ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0;
`

/** Migration 011: App 自托管更新表 */
export const migration011 = `
-- 兼容历史 schema：如果表已存在且由旧代码创建，不重建
-- 新部署会创建下面这个表（不带 apk_filename，文件名由 version_name 派生）
CREATE TABLE IF NOT EXISTS app_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version_name TEXT NOT NULL,
    version_code INTEGER NOT NULL,
    changelog TEXT,
    force_update INTEGER DEFAULT 0,
    apk_url TEXT NOT NULL,
    apk_size INTEGER NOT NULL,
    is_active INTEGER DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_app_updates_active ON app_updates(is_active);
CREATE INDEX IF NOT EXISTS idx_app_updates_version_code ON app_updates(version_code);
`

/** Migration 010: 补全外键 ON DELETE 策略 + 清理冗余单列索引 */
export const migration010 = `
-- SQLite 不支持修改已有外键的 ON DELETE 策略。
-- 需要重建表或在新环境重建。当前版本提供 DROP/CREATE 脚本（保留数据）
-- 实际修复：开启外键后，PRAGMA foreign_key_check 应通过

-- 清理 4 个冗余单列索引（被 idx_transactions_stats 等复合索引覆盖）
DROP INDEX IF EXISTS idx_transactions_type;
DROP INDEX IF EXISTS idx_transactions_status;
DROP INDEX IF EXISTS idx_transactions_deleted;
DROP INDEX IF EXISTS idx_transactions_category;

-- 为 subscriptions scheduler 扫描添加 partial 索引
CREATE INDEX IF NOT EXISTS idx_subscriptions_due
  ON subscriptions(user_id, next_payment_date)
  WHERE status = 'active' AND auto_record = 1;
`

/**
 * Migration 012: 落地追踪 + 预筛记录（不重建任何已有表）
 *
 * 背景：
 * 1. `ai_parse_logs.final_items` 845 条全空、`user_modified` 恒为 0，
 *    `ai_memories` 零行——服务端没有「AI 抽的数到底进没进账本」这个事实。
 * 2. 1419 条日志里 759 条（53%）是被入站分流挡下的纯噪声，
 *    它们混在 `status` 里把「空结果率」这个指标彻底污染了。
 *
 * 两条决策：
 * - **不重建 ai_parse_logs**。为了加一个 `filtered` 状态去 DROP+RENAME 一张
 *   1419 行的表，收益不抵风险（虽然实测只要 8.6ms 且在事务里）。改为新建一张
 *   独立的小表记录「这次没调模型」——语义上也更准：**没调模型不是一次解析，
 *   它是另一个事件**，本来就不该和解析结果混在一个 status 里。
 * - `transactions` 只做 ADD COLUMN。SQLite 的 ADD COLUMN 是纯元数据操作，
 *   不重写表、不动已有行。
 */
export const migration012 = `
-- 1) 交易关联回解析日志：ADD COLUMN 不重建表
ALTER TABLE transactions ADD COLUMN parse_log_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_transactions_parse_log
  ON transactions(parse_log_id);

-- 2) 被规则挡下、没有调用模型的记录（入站分流 / 出站校验）
CREATE TABLE IF NOT EXISTS ai_parse_filters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  raw_input TEXT NOT NULL,
  cleaned_input TEXT,
  -- inbound = 调模型前挡下；outbound = 模型给了结果后判定为噪声
  stage TEXT NOT NULL CHECK(stage IN ('inbound', 'outbound')),
  -- classifyNotification 的档位：0=命中噪声 4=无任何信号
  tier INTEGER NOT NULL,
  reasons TEXT,
  -- 判定本身花掉的毫秒数（分流是纯字符串匹配，应当 <1ms）
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_parse_filters_user    ON ai_parse_filters(user_id);
CREATE INDEX IF NOT EXISTS idx_ai_parse_filters_stage   ON ai_parse_filters(stage);
CREATE INDEX IF NOT EXISTS idx_ai_parse_filters_created ON ai_parse_filters(created_at);
`

/**
 * Migration 013: 资产快照支持份额与净投入
 *
 * 背景：`asset_snapshots` 表一直在，但只有 `balance` 一列，且写入路径
 * （`POST /api/assets/snapshot`，**已于 2026-10 删除**）是从流水回算余额——而 551/553 笔交易
 * 没有 account_id，回算结果全错。所以这张表至今 0 行。
 *
 * 改成手动填写快照：既然回算不可靠，就直接记「某天这个账户值多少」。
 * 快照是采样不是流水，漏了能补，这是不依赖流水完整性的关键。
 *
 * 两个新列的节奏不同，这是设计要点：
 *   - balance        每天变（行情在动）
 *   - quantity       只在交易时变（份额/股数）
 *   - total_invested 只在交易时变（净投入）
 *
 * 放在快照行上而不是 accounts 上，是为了历史保真：11 月加仓改了
 * accounts.total_invested，10 月 1 日那天的浮盈会被追溯改写。
 */
export const migration013 = `
ALTER TABLE asset_snapshots ADD COLUMN quantity INTEGER;
ALTER TABLE asset_snapshots ADD COLUMN total_invested INTEGER;

-- 每个账户取最新一条快照的查询很频繁（净资产、持仓盈亏都要用）
CREATE INDEX IF NOT EXISTS idx_asset_snapshots_user_date
  ON asset_snapshots(user_id, snapshot_date DESC);
`

/**
 * Migration 014: 按标的的持仓 + 行情历史
 *
 * 上一版（migration013）只给 `asset_snapshots` 加了份额/净投入，那是**账户级**的
 * 简化：适合「每天手填一次余额」。但账户级无法自动估值——不知道买的是什么标的，
 * `总投入 ÷ 总股数` 算不出任何价格（ETF 是「份」、股票是「股」，不能加总）。
 *
 * 所以拆成两层，各管一件事：
 *   investments       持仓（低频）：代码、份额、净投入。你一个月改一次
 *   investment_quotes 行情（高频）：每次抓取写一条，形成价格曲线
 *
 * 估值由这两张表实时算出，**不再手填市值**。资产账户里「今天值多少」
 * 这件事从「每天动手」变成「系统每天算」。
 *
 * investment_quotes 保留 quote_date（行情自带日期）与 created_at（抓取时刻）两列：
 * 非交易日跑定时任务时，两者不同——用 quote_date 当快照日期天然去重，
 * 不会造出「今天价格很新鲜」的假象。
 */
export const migration014 = `
CREATE TABLE IF NOT EXISTS investments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  code TEXT NOT NULL,                    -- 规范化代码：sh518880 / sz159937
  name TEXT,
  market TEXT,                           -- sh / sz / hk / us / hf
  kind TEXT NOT NULL DEFAULT 'etf',       -- etf|stock|fund|gold_gram
  quantity REAL NOT NULL DEFAULT 0,       -- 份额/股数；gold_gram 为克数
  -- cost_basis = 该标的的累计投入（分），**可空**。
  -- 为什么可空且不强填：净投入在多标的账户里没法自动拆分到每只标的，
  -- 不填就只出账户级浮盈（asset_snapshots.total_invested），填了才能量单只标的收益。
  -- 改名自 total_invested：账户级净投入也叫 total_invested，同名迟早搞混，
  -- 单只标的的那份改叫 cost_basis 区分开。
  cost_basis INTEGER,
  note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, account_id, code)
);

CREATE INDEX IF NOT EXISTS idx_investments_user    ON investments(user_id, is_active);
CREATE INDEX IF NOT EXISTS idx_investments_account ON investments(account_id);

CREATE TABLE IF NOT EXISTS investment_quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  name TEXT,
  price REAL NOT NULL,
  prev_close REAL,
  change_rate REAL,
  quote_date TEXT NOT NULL,              -- 行情自带日期（非交易日会停在上一交易日）
  quoted_at TEXT NOT NULL,               -- 行情自带时间戳
  source TEXT NOT NULL DEFAULT 'tencent',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(code, quote_date, quoted_at)    -- 同一时刻重复抓取直接忽略
);

CREATE INDEX IF NOT EXISTS idx_quotes_code_date ON investment_quotes(code, quote_date DESC);
`

/**
 * Migration 015: 补建 ai_parse_filters（修生产库与代码不一致）
 *
 * 为什么存在：migration 012 曾被原地改写——线上生产库记录的是它的早期版本
 * （重建过 ai_parse_logs 以放宽 status 约束），而 012 当前定义里新建的
 * `ai_parse_filters` 表在生产库里**从未落地**。因为 012 已被标记 applied，
 * 不会重跑，这张表就一直缺。新代码一旦调用 recordFiltered() 就会因表不存在抛错。
 *
 * 本迁移**只**补建这张表 + 它的三个索引，全部 IF NOT EXISTS：
 * 不动 012 历史、不重建任何已有表、不改 schema_migrations 既有记录。
 * 幂等的唯一理由：有的环境（新部署）012 的 C 版已经把表建好了，
 * 015 在那里重复跑必须是无操作而不是报错。
 *
 * 表与索引定义与 migration 012 里的那份**逐字一致**，确保两条路径收敛到同一结构。
 */
export const migration015 = `
CREATE TABLE IF NOT EXISTS ai_parse_filters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  raw_input TEXT NOT NULL,
  cleaned_input TEXT,
  -- inbound = 调模型前挡下；outbound = 模型给了结果后判定为噪声
  stage TEXT NOT NULL CHECK(stage IN ('inbound', 'outbound')),
  -- classifyNotification 的档位：0=命中噪声 4=无任何信号
  tier INTEGER NOT NULL,
  reasons TEXT,
  -- 判定本身花掉的毫秒数（分流是纯字符串匹配，应当 <1ms）
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_parse_filters_user    ON ai_parse_filters(user_id);
CREATE INDEX IF NOT EXISTS idx_ai_parse_filters_stage   ON ai_parse_filters(stage);
CREATE INDEX IF NOT EXISTS idx_ai_parse_filters_created ON ai_parse_filters(created_at);
`

/**
 * Migration 016: 整理投资相关的列归属
 *
 * 用户的口径：「投入不要针对单只持仓股，计算总投入就可以」，且
 * 「账户总价值 = 股数×单价 + 余额」。据此三件事：
 *
 * 1. **删 `investments.cost_basis`**（单只成本）。
 *    留着它就会有人去算单只盈亏，而单只浮盈与账户级浮盈天然不同
 *    （后者含现金），同屏显示就会符号打架 —— 真实出现过：
 *    头条「浮动盈亏 +14,170」/ 同一只持仓行「−13,830」。
 * 2. **总投入从快照搬到账户**（`accounts.invested_total`）。
 *    它只在存钱/取钱时变，是**账户属性**不是每日读数；
 *    放快照里会导致「改一次总投入得伪造一条带日期的快照」。
 * 3. **删 `asset_snapshots.quantity` / `total_invested`**。
 *    份额已经按标的记在 `investments.quantity`；总投入搬到账户。
 *    留着两处冗余列，迟早有人写错那一边。
 *
 * 安全前提（已核实）：`investments` 的 is_active=1 行数为 0、
 * `asset_snapshots` 行数为 0，没有真实数据会丢。
 * SQLite 3.46 支持 DROP COLUMN，这几列都无索引无视图依赖。
 */
export const migration016 = `
-- 2 先做：把快照里已有的总投入搬到账户，再删列（生产是 0 行，这里为其它环境保底）
ALTER TABLE accounts ADD COLUMN invested_total INTEGER;

UPDATE accounts SET invested_total = (
  SELECT s.total_invested FROM asset_snapshots s
   WHERE s.account_id = accounts.id AND s.total_invested IS NOT NULL
   ORDER BY s.snapshot_date DESC LIMIT 1
) WHERE invested_total IS NULL;

-- 1 & 3：删掉三列冗余/误导性字段
ALTER TABLE investments DROP COLUMN cost_basis;
ALTER TABLE asset_snapshots DROP COLUMN quantity;
ALTER TABLE asset_snapshots DROP COLUMN total_invested;
`

/**
 * 017 — 账户余额改为「增量调整 + 手填覆盖」的单一真源。
 *
 * 之前的两种口径（每次重算的派生 / 手填的每日快照）会打架：仪表读一个数、
 * 账户页读另一个数。这次统一成：
 *
 *     accounts.balance            权威的当前余额
 *     accounts.balance_as_of_txn_id 基准线：手填时已存在的最大流水 id
 *
 * 不变量：**balance == 上次手填的值 + 基准线之后所有有归属流水的增减**。
 * 因为**从不重放**基准线之前的流水，所以手填的修正永远不会被重复计算。
 *
 * 存量回填：优先用最近一次手填快照（用户明确说过那些修正代表「当时看到的
 * 真实余额」，继续有效），没有快照才退回期初余额。
 */
export const migration017 = `
ALTER TABLE accounts ADD COLUMN balance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN balance_as_of_txn_id INTEGER NOT NULL DEFAULT 0;

-- ① 有手填快照的账户：以快照为准。
--    基准线取「快照写入之前就已存在」的流水 id——不是迁移时刻的 MAX(id)。
--    取错会让「快照之后、迁移之前新建的」有归属流水被当成已烤进而永久丢失。
UPDATE accounts SET
  balance = COALESCE((
    SELECT s.balance FROM asset_snapshots s
     WHERE s.user_id = accounts.user_id AND s.account_id = accounts.id
     ORDER BY s.snapshot_date DESC, s.id DESC LIMIT 1
  ), COALESCE(initial_balance, 0))
  -- 快照是「那一刻」的余额；此后新建的有归属流水仍然要加减，不能被当成已烤进
  + COALESCE((SELECT SUM(CASE WHEN t.type='income'  THEN t.amount ELSE 0 END) FROM transactions t
               WHERE t.user_id = accounts.user_id AND t.account_id = accounts.id
                 AND t.status='confirmed' AND t.deleted_at IS NULL
                 AND t.created_at > (SELECT s2.created_at FROM asset_snapshots s2
                                      WHERE s2.user_id = accounts.user_id AND s2.account_id = accounts.id
                                      ORDER BY s2.snapshot_date DESC, s2.id DESC LIMIT 1)), 0)
  - COALESCE((SELECT SUM(CASE WHEN t.type='expense' THEN t.amount ELSE 0 END) FROM transactions t
               WHERE t.user_id = accounts.user_id AND t.account_id = accounts.id
                 AND t.status='confirmed' AND t.deleted_at IS NULL
                 AND t.created_at > (SELECT s2.created_at FROM asset_snapshots s2
                                      WHERE s2.user_id = accounts.user_id AND s2.account_id = accounts.id
                                      ORDER BY s2.snapshot_date DESC, s2.id DESC LIMIT 1)), 0)
  + COALESCE((SELECT SUM(t.amount) FROM transactions t
               WHERE t.user_id = accounts.user_id AND t.type='transfer'
                 AND t.target_account_id = accounts.id AND t.status='confirmed' AND t.deleted_at IS NULL
                 AND t.created_at > (SELECT s2.created_at FROM asset_snapshots s2
                                      WHERE s2.user_id = accounts.user_id AND s2.account_id = accounts.id
                                      ORDER BY s2.snapshot_date DESC, s2.id DESC LIMIT 1)), 0)
  - COALESCE((SELECT SUM(t.amount) FROM transactions t
               WHERE t.user_id = accounts.user_id AND t.type='transfer'
                 AND t.account_id = accounts.id AND t.status='confirmed' AND t.deleted_at IS NULL
                 AND t.created_at > (SELECT s2.created_at FROM asset_snapshots s2
                                      WHERE s2.user_id = accounts.user_id AND s2.account_id = accounts.id
                                      ORDER BY s2.snapshot_date DESC, s2.id DESC LIMIT 1)), 0),
  balance_as_of_txn_id = COALESCE((
    SELECT MAX(t.id) FROM transactions t
     WHERE t.user_id = accounts.user_id
       AND t.created_at <= (
         SELECT s2.created_at FROM asset_snapshots s2
          WHERE s2.user_id = accounts.user_id AND s2.account_id = accounts.id
          ORDER BY s2.snapshot_date DESC, s2.id DESC LIMIT 1)
  ), 0)
WHERE EXISTS (SELECT 1 FROM asset_snapshots s WHERE s.user_id = accounts.user_id AND s.account_id = accounts.id);

-- ② 没有手填快照的账户：基准线 = 0 ⇒ 所有有归属流水都参与加减，
--    所以必须在这里**重放一遍存量流水**，否则迁移当天就违反自己声明的不变量。
--    判据用 EXISTS(snapshot) 而不是 balance_as_of_txn_id = 0——
--    后者会把「有快照但该用户一笔账都没记过」的账户误判为无快照，
--    用 initial_balance 覆盖掉快照值（实测：快照 88888 → 迁移后 0）。
UPDATE accounts SET
  balance = COALESCE(initial_balance, 0)
    + COALESCE((SELECT SUM(CASE WHEN t.type='income'  THEN t.amount ELSE 0 END) FROM transactions t
                 WHERE t.user_id = accounts.user_id AND t.account_id = accounts.id
                   AND t.status='confirmed' AND t.deleted_at IS NULL), 0)
    - COALESCE((SELECT SUM(CASE WHEN t.type='expense' THEN t.amount ELSE 0 END) FROM transactions t
                 WHERE t.user_id = accounts.user_id AND t.account_id = accounts.id
                   AND t.status='confirmed' AND t.deleted_at IS NULL), 0)
    + COALESCE((SELECT SUM(t.amount) FROM transactions t
                 WHERE t.user_id = accounts.user_id AND t.type='transfer'
                   AND t.target_account_id = accounts.id
                   AND t.status='confirmed' AND t.deleted_at IS NULL), 0)
    - COALESCE((SELECT SUM(t.amount) FROM transactions t
                 WHERE t.user_id = accounts.user_id AND t.type='transfer'
                   AND t.account_id = accounts.id
                   AND t.status='confirmed' AND t.deleted_at IS NULL), 0)
WHERE NOT EXISTS (SELECT 1 FROM asset_snapshots s WHERE s.user_id = accounts.user_id AND s.account_id = accounts.id);
`

/**
 * 018 — app_updates.version_code 唯一约束（幂等）。
 *
 * 背景：`app_updates` 从 011 建表起就没有 UNIQUE(version_code)，而上传接口
 * 靠「SELECT 当前激活版本 → 比较 → INSERT」保证单调，多实例并发/重试下
 * 仍可能落重复行。这里补上唯一索引。
 *
 * ⚠️ 生产库可能已有重复（日志里有 26 次上传），直接建唯一索引会让**启动失败**。
 * 所以先安全去重：同 version_code 只留一条，优先保留 `is_active=1`（当前激活），
 * 其次保留 id 最大的（最新）。判据用「不存在比它更该留的兄弟行」表达，
 * 对 is_active 为 NULL 的行也成立（COALESCE 成 0）。
 *
 * 去重 + 建索引都在 db/index.ts 的 migration 事务里执行，中途失败整体回滚。
 */
export const migration018 = `
DELETE FROM app_updates
 WHERE id NOT IN (
   SELECT x.id FROM app_updates x
    WHERE NOT EXISTS (
      SELECT 1 FROM app_updates y
       WHERE y.version_code = x.version_code
         AND y.id <> x.id
         AND (
           COALESCE(y.is_active, 0) > COALESCE(x.is_active, 0)
           OR (COALESCE(y.is_active, 0) = COALESCE(x.is_active, 0) AND y.id > x.id)
         )
    )
 );

-- 011 建的同名列是非唯一索引；先删掉再以同名重建为唯一索引，避免两个索引冗余
DROP INDEX IF EXISTS idx_app_updates_version_code;
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_updates_version_code
  ON app_updates(version_code);
`

/**
 * 019 — 解析入参上下文落库（契约 docs/server/API.md 附录 C §5）。
 *
 * 客户端在 `POST /api/ai/parse` 里多送 `channel` / `source` / `received_at` / `hints`，
 * 服务端这些字段**只做归因与留档**（`hints` 明确不喂 prompt），所以要给两张表加列：
 *
 *   ai_parse_logs     channel / source_package / received_at / hints
 *   ai_parse_filters  channel / source_package
 *
 * 为什么用 `ALTER TABLE ADD COLUMN` 而不是重建表（照 016/017 的风格）：
 * - 老行天然为 NULL，向后兼容（读到的旧日志就是「没有入口归因」这个事实）；
 * - `ai_parse_logs` 线上有上千行真实解析记录，为了加几个可空列去 DROP+RENAME
 *   迁移风险远大于收益，而且 CHECK 约束/索引都得原样搬一遍。
 *
 * 靠 `schema_migrations` 保证这段 SQL 每个库只跑一次（见 db/index.ts）。
 * 不带 DEFAULT / NOT NULL：新列对旧代码完全透明，旧 INSERT 语句不受影响。
 * `hints` 存 JSON 字符串（与 parsed_items 同风格），不是可拆分的列——
 * 现在只用来算 `hints_conflict`，「hints 里到底有哪些键」还会演进，拆成列等于提前上锁。
 */
export const migration019 = `
ALTER TABLE ai_parse_logs ADD COLUMN channel TEXT;
ALTER TABLE ai_parse_logs ADD COLUMN source_package TEXT;
ALTER TABLE ai_parse_logs ADD COLUMN received_at TEXT;
ALTER TABLE ai_parse_logs ADD COLUMN hints TEXT;

ALTER TABLE ai_parse_filters ADD COLUMN channel TEXT;
ALTER TABLE ai_parse_filters ADD COLUMN source_package TEXT;
`

/**
 * 020 — 通知规则内容 hash + version 唯一（发布与真源规则见 docs/server/ARCHITECTURE.md §3.7）。
 *
 * ETag 从「手填 version」改为「内容 hash」后需要把 hash 落库：
 *   - `content_hash TEXT`：激活版本的内容指纹（旧行为 NULL）；
 *   - `version` 唯一：手填 version 曾可重复，ETag 一旦绑 hash 也要防重复内容；
 *   - `content_hash` 唯一：同内容不重复入库（SQLite 唯一索引允许多个 NULL，老行为 NULL 不冲突）。
 *
 * 建唯一索引前先安全去重（照 migration018 的写法）：生产库历史上可能有重复 version
 * （`update_rules.sh` 手推 / 并发写），直接建唯一索引会让**启动失败**。
 * 去重口径：同 version 保留 id 最大的一条（最新写入）。
 */
export const migration020 = `
ALTER TABLE notification_rules ADD COLUMN content_hash TEXT;

DELETE FROM notification_rules
 WHERE id NOT IN (
   SELECT MAX(id) FROM notification_rules GROUP BY version
 );

-- 007 建的同名列是非唯一索引；先删掉再以同名重建为唯一索引，避免两个索引冗余
DROP INDEX IF EXISTS idx_notification_rules_version;
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_rules_version
  ON notification_rules(version);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_rules_content_hash
  ON notification_rules(content_hash);
`

/**
 * 021 — 客户端拦截计数上报（契约 §4）。
 *
 * 为什么不复用 `ai_parse_filters`：那张表是「服务端挡了哪些」的**逐条事件**
 * （DATA §10.4 刻意与 `ai_parse_logs` 分离）；客户端上报是**按窗口聚合的计数**
 * 且带客户端特有维度（自身通知/去重/熔断）。混在一起会让「服务端 53%」不可比。
 *
 * 两张表：
 *   client_filter_stats  按 (窗口 × 渠道 × rule_id) 的命中数
 *   client_filter_totals 同一窗口的通知总数/拦截总数（拦截率的分母）
 *
 * ⚠️ `channel` 进唯一键且**不允许为 NULL**：SQLite 唯一索引里 NULL 互不相等，
 * 允许 NULL 会让重复上报变成多行（幂等失效）。
 */
export const migration021 = `
CREATE TABLE IF NOT EXISTS client_filter_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  client_version TEXT NOT NULL,
  channel TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  hits INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, client_version, channel, window_start, window_end, rule_id)
);

CREATE INDEX IF NOT EXISTS idx_client_filter_stats_user_window
  ON client_filter_stats(user_id, window_end);

CREATE TABLE IF NOT EXISTS client_filter_totals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  client_version TEXT NOT NULL,
  channel TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  notifications INTEGER NOT NULL,
  blocked INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, client_version, channel, window_start, window_end)
);

CREATE INDEX IF NOT EXISTS idx_client_filter_totals_user_window
  ON client_filter_totals(user_id, window_end);
`

/**
 * 022 — AI 失败可观测（`failure_code` + `attempts`）。
 *
 * 背景：客户端把「解析失败 → 落用户待审列表」收紧为「失败即不打扰用户」后，
 * **失败率成了唯一能发现「AI 挂了」的信号**。而原来的 `status` 只有 4 个值，
 * 且把两件不同的事混在一起：
 *
 *   - `status='empty'` 既是「AI 判非账」（回了 `[]`，**不是失败**），
 *     又被当成「模型输出不可用」；
 *   - `status='error'` 下面压着 401 / 429 / 4xx / 5xx / JSON 格式错 —— 重试策略
 *     与排障都区分不开。
 *
 * 所以加两列（都是可空，老行 NULL = 「没失败」/「未重试」这个事实）：
 *   - `failure_code`：`lib/ai-failure.ts` 的枚举（NULL = 本次没有失败）；
 *   - `attempts`：本次解析实际调了几次模型（服务端同步重试，1 = 没重试）。
 *
 * 为什么仍是 `ALTER TABLE ADD COLUMN`（照 019/020/021）：线上表上千行真实解析记录，
 * 为两列可空字段重建表风险远大于收益；`status` 的 CHECK 约束也**不动**——
 * 「判非账」与「失败」的拆分由 `failure_code IS NULL` 表达，不靠新增枚举值。
 */
export const migration022 = `
ALTER TABLE ai_parse_logs ADD COLUMN failure_code TEXT;
ALTER TABLE ai_parse_logs ADD COLUMN attempts INTEGER;
`

/**
 * 023 — 「不确定」人工裁决记录（design: docs/server/ARCHITECTURE.md §3.9）。
 *
 * 机器事实与人工意见**分开存**：裁决**绝不改 `ai_parse_logs`**（那是「机器事实」的留痕），
 * 也**绝不写 `transactions`**（不绕过「未确认不得声称已记」）。本表只记「人看了这条失败记录，
 * 判断它是什么」——`mark_not_bill` / `mark_rule_missing` 同时充当**规则/语料候选池**
 * （只落库待人工整理，最终改动仍走 `rules.json` 发布流程，不允许在线改判据）。
 *
 * `UNIQUE(parse_log_id, admin_id, action)`：
 *   - 同一管理员对同一 log 重复提交 = **幂等**（不会堆重复行）；
 *   - 同 log **不同 action 允许**（改判留历史），**当前态取最新一行**（历史不删，审计要求）。
 *
 * ⚠️ FK：`parse_log_id → ai_parse_logs(id)`、`admin_id → users(id)`。删除用户时
 * `purgeUserData` 必须**先**清这里的行，否则外键约束会让「有裁决记录的用户」删不掉。
 */
export const migration023 = `
CREATE TABLE IF NOT EXISTS admin_unparsed_triage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parse_log_id INTEGER NOT NULL REFERENCES ai_parse_logs(id),
  action TEXT NOT NULL CHECK(action IN ('mark_bill', 'mark_not_bill', 'mark_rule_missing')),
  reason TEXT NOT NULL,
  admin_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(parse_log_id, admin_id, action)
);
CREATE INDEX IF NOT EXISTS idx_admin_unparsed_triage_log ON admin_unparsed_triage(parse_log_id);
`

/**
 * 024 — 客户端拦截内容采集（契约 docs/server/API.md 附录 C §11.3 / §11.4）。
 *
 * 客户端在本地丢掉的样本（结构摘要 + 命中片段；P1 默认带原文）落这张表，供 admin review
 * 与规则收敛。与 `client_filter_stats`（⑤ 聚合计数）**分开存**：计数回答「拦了多少」，
 * 样本回答「拦的是什么」——后者的正文可能很长，混进聚合表会把那张表撑爆并破坏幂等键。
 *
 * 硬边界（§11.5）：**绝不写 `transactions`、绝不调 AI、绝不回推客户端**。
 *
 * `UNIQUE(user_id, content_hash, blocked_by)`：客户端 best-effort 重发同一窗口时，
 * 同一样本只落一次（重复走路由的 `duplicates` 分支）——这是「重发安全」的唯一保障。
 * 一条样本可能命中多条规则（`blocked_by` 不同），所以去重键含 `blocked_by`。
 *
 * `label`：NULL = 未裁决；`is_bill` / `not_bill` 由 admin 标注（同 `admin_unparsed_triage`
 * 的人工意见口径）。**不加 CHECK**：将来可能新增标注取值，加 CHECK 会逼一次 migration。
 *
 * ⚠️ `user_id → users(id) ON DELETE CASCADE`：必须把本表加进 `routes/admin.ts` 的
 * `USER_SCOPED_TABLES`，否则删用户时外键约束删不掉（新增带 user_id 外键的表漏加是真实事故点）。
 */
export const migration024 = `
CREATE TABLE IF NOT EXISTS client_capture_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_version TEXT,
  channel TEXT NOT NULL,
  package TEXT NOT NULL,
  kind TEXT NOT NULL,
  stage TEXT NOT NULL,
  blocked_by TEXT NOT NULL,
  tier INTEGER,
  received_at TEXT,
  text TEXT,
  text_len INTEGER,
  content_hash TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, content_hash, blocked_by)
);
CREATE INDEX IF NOT EXISTS idx_client_capture_samples_created_at ON client_capture_samples(created_at);
CREATE INDEX IF NOT EXISTS idx_client_capture_samples_blocked_by ON client_capture_samples(blocked_by);
CREATE INDEX IF NOT EXISTS idx_client_capture_samples_package ON client_capture_samples(package);
`

/**
 * 025 — App 自托管更新增加 APK SHA-256 完整性校验字段。
 *
 * 老记录该列为 NULL（客户端对其保持向后兼容，仅在非空时做强校验；新上传 APK 一律计算并落库）。
 */
export const migration025 = `
ALTER TABLE app_updates ADD COLUMN apk_sha256 TEXT;
`
