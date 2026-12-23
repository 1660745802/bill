/**
 * 数据库连接初始化 + Migration 执行
 * 使用 better-sqlite3 同步 API
 */
import Database from 'better-sqlite3'
import path from 'node:path'
import fs from 'node:fs'
import { config } from '../config.js'
import { migration001, migration002, migration003, migration004, migration005, migration006, migration007, migration008, migration009, migration010, migration011, migration012, migration013, migration014, migration015, migration016, migration017, migration018, migration019, migration020, migration021, migration022, migration023, migration024, migration025, seedSettings } from './schema.js'

let db: Database.Database

/**
 * 获取数据库实例（单例）
 */
export function getDb(): Database.Database {
  if (!db) {
    throw new Error('数据库未初始化，请先调用 initDb()')
  }
  return db
}

/**
 * 初始化数据库：创建文件目录 + 建表 + 执行 migration + seed 数据
 */
export function initDb(): Database.Database {
  // 确保数据目录存在
  const dbDir = path.dirname(config.dbPath)
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true })
  }

  // 创建/打开数据库
  db = new Database(config.dbPath)

  // 开启 WAL 模式（提升并发读性能）
  db.pragma('journal_mode = WAL')
  // 写冲突等待：better-sqlite3 是同步驱动，不设 busy_timeout 时
  // 另一个连接（备份脚本 / 第二个进程）持写锁会立刻抛 SQLITE_BUSY
  db.pragma('busy_timeout = 5000')
  // 开启外键约束
  db.pragma('foreign_keys = ON')

  // 执行 migration
  runMigrations()

  return db
}

/**
 * 关闭数据库连接
 */
export function closeDb(): void {
  if (db) {
    db.close()
  }
}

/**
 * 执行 migration（幂等）
 * 检查 schema_migrations 表中已应用的版本，只执行未应用的
 */
function runMigrations(): void {
  // 先确保 schema_migrations 表存在（鸡生蛋问题）
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)

  const migrations: Array<{ version: number; name: string; sql: string }> = [
    { version: 1, name: 'initial_schema', sql: migration001 },
    { version: 2, name: 'ai_parse_logs', sql: migration002 },
    { version: 3, name: 'stats_indexes', sql: migration003 },
    { version: 4, name: 'ai_memories', sql: migration004 },
    { version: 5, name: 'subscriptions', sql: migration005 },
    { version: 6, name: 'app_logs', sql: migration006 },
    { version: 7, name: 'notification_rules', sql: migration007 },
    { version: 8, name: 'financial_workstation', sql: migration008 },
    { version: 9, name: 'jwt_token_version', sql: migration009 },
    { version: 10, name: 'cleanup_redundant_indexes', sql: migration010 },
    { version: 11, name: 'app_updates', sql: migration011 },
    { version: 12, name: 'parse_filter_and_landing', sql: migration012 },
    { version: 13, name: 'asset_snapshot_position', sql: migration013 },
    { version: 14, name: 'investments_and_quotes', sql: migration014 },
    { version: 15, name: 'ai_parse_filters_backfill', sql: migration015 },
    { version: 16, name: 'drop_holding_cost_basis', sql: migration016 },
    { version: 17, name: 'account_balance_single_source', sql: migration017 },
    { version: 18, name: 'app_updates_version_code_unique', sql: migration018 },
    { version: 19, name: 'ai_parse_input_context', sql: migration019 },
    { version: 20, name: 'notification_rules_content_hash', sql: migration020 },
    { version: 21, name: 'client_filter_stats', sql: migration021 },
    { version: 22, name: 'ai_failure_observability', sql: migration022 },
    { version: 23, name: 'admin_unparsed_triage', sql: migration023 },
    { version: 24, name: 'client_capture_samples', sql: migration024 },
    { version: 25, name: 'app_updates_apk_sha256', sql: migration025 },
  ]

  const applied = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number }>
  const appliedVersions = new Set(applied.map((r) => r.version))

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue
    }

    // 在事务内执行 migration
    const runMigration = db.transaction(() => {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(
        migration.version,
        migration.name,
      )
    })

    runMigration()
    console.log(`[DB] Migration #${migration.version} (${migration.name}) applied`)
  }

  // Seed 默认数据
  db.exec(seedSettings)
}
