/**
 * 认证服务 - 注册/登录/用户信息
 */
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { z } from 'zod'
import { getDb } from '../db/index.js'
import { config, PLACEHOLDER_ADMIN_PASSWORDS } from '../config.js'
import {
  insertDefaultExpenseCategories,
  insertDefaultIncomeCategories,
  insertDefaultAccounts,
} from '../db/schema.js'
import type { JwtPayload } from '../middleware/auth.js'
import { today } from '../lib/date.js'

// bcrypt 只使用前72个 UTF-8 字节：只约束新密码，登录/旧密码比对保留历史兼容。
export const newPasswordSchema = z.string()
  .min(6, '密码至少6个字符')
  .max(50, '密码最多50个字符')
  .refine((password) => Buffer.byteLength(password, 'utf8') <= 72, '密码的 UTF-8 编码不能超过72字节')

function hashNewPassword(password: string): string {
  // 初始管理员允许超过 HTTP 的50字符上限，但仍不能被 bcrypt 截断。
  const input = z.string().refine((value) => Buffer.byteLength(value, 'utf8') <= 72,
    '密码的 UTF-8 编码不能超过72字节').parse(password)
  return bcrypt.hashSync(input, 12)
}

export interface RegisterInput {
  username: string
  password: string
  invite_code: string
  nickname?: string
}

export interface LoginInput {
  username: string
  password: string
}

export interface UserInfo {
  id: number
  username: string
  nickname: string | null
  role: string
}

interface UserRow {
  id: number
  username: string
  password_hash: string
  nickname: string | null
  role: string
  is_active: number
}

interface InviteCodeRow {
  id: number
  code: string
  max_uses: number
  used_count: number
  expires_at: string | null
}

/**
 * 签发 JWT（永不过期，含 token_version 用于失效控制）
 *
 * 失效策略：users.token_version 单调递增。JWT payload 含 ver。
 * 任意时刻改密 / 重置 / 禁用用户时，BUMP 该用户的 token_version，
 * 所有旧 JWT 在中间件校验时因 ver 不匹配而失效。
 * 不需要维护 jti 黑名单（O(1) 失效，无查询开销）。
 *
 * 注意：token 本身不设过期时间，用户不会被动要求重新登录；
 * 需要强制某设备下线时，通过改密/重置 bump token_version 即可。
 */
function signToken(userId: number, role: string, tokenVersion: number): string {
  return jwt.sign({ userId, role, ver: tokenVersion } as JwtPayload, config.jwtSecret)
}

/**
 * 获取用户当前 token_version
 */
export function getUserTokenVersion(userId: number): number {
  const db = getDb()
  const row = db
    .prepare(`SELECT COALESCE(token_version, 0) AS v FROM users WHERE id = ?`)
    .get(userId) as { v: number } | undefined
  return row?.v ?? 0
}

/**
 * 为指定用户签发新 token（读取库里的最新 token_version）
 * 用于改密后给当前设备续期：旧 token 因 token_version 自增而失效，
 * 新 token 携带自增后的版本，其他设备的 token 不受影响。
 */
export function issueToken(userId: number, role: string): string {
  return signToken(userId, role, getUserTokenVersion(userId))
}

/**
 * 注册：校验邀请码 → 创建用户 → 生成默认分类/账户 → 返回 JWT
 */
export function register(input: RegisterInput): { token: string; user: UserInfo } {
  const db = getDb()

  // 「今天」用**北京时间**（lib/date.ts，见 DATA.md §1.2），不是 SQLite 的
  // `datetime('now')`（UTC）。原实现到北京 08:00 就判过期，早/晚 8 小时。
  // 过期日当天按北京整日有效：expires_at（YYYY-MM-DD）>= 今天。
  const todayStr = today()

  // 1. 校验邀请码
  const inviteCode = db
    .prepare(
      `SELECT id, code, max_uses, used_count, expires_at FROM invite_codes
       WHERE code = ? AND used_count < max_uses
       AND (expires_at IS NULL OR expires_at >= ?)`,
    )
    .get(input.invite_code, todayStr) as InviteCodeRow | undefined

  if (!inviteCode) {
    throw new AppError(2001, '邀请码无效、已用完或已过期')
  }

  // 2. 检查用户名是否已存在
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(input.username)
  if (existing) {
    throw new AppError(2002, '用户名已被注册')
  }

  // 3. 在事务内完成：创建用户 + 默认分类 + 默认账户 + 邀请码计数+1
  const passwordHash = hashNewPassword(input.password)

  let result: UserInfo
  try {
    result = db.transaction(() => {
      // 创建用户
      const insertUser = db.prepare(
        `INSERT INTO users (username, password_hash, nickname, role) VALUES (?, ?, ?, 'user')`,
      )
      const userResult = insertUser.run(input.username, passwordHash, input.nickname || null)
      const userId = Number(userResult.lastInsertRowid)

      // 生成默认分类
      insertDefaultExpenseCategories(db, userId)
      insertDefaultIncomeCategories(db, userId)

      // 生成默认账户
      insertDefaultAccounts(db, userId)

      // 邀请码计数 +1：**条件更新**，把「还有名额」的判定与扣减合成一个原子操作。
      // 原先在外面 SELECT 判 `used_count < max_uses`、这里无条件 +1：单进程下靠
      // better-sqlite3 同步执行侥幸安全，多实例（两个进程共用一个 sqlite 文件）
      // 会双双通过检查 → 超发。changes === 0 说明刚好被另一请求用完或过期了 → 回滚整单。
      const consumed = db
        .prepare(
          `UPDATE invite_codes SET used_count = used_count + 1
            WHERE id = ? AND used_count < max_uses
              AND (expires_at IS NULL OR expires_at >= ?)`,
        )
        .run(inviteCode.id, todayStr)
      if (consumed.changes === 0) {
        throw new AppError(2001, '邀请码无效、已用完或已过期')
      }

      return {
        id: userId,
        username: input.username,
        nickname: input.nickname || null,
        role: 'user' as const,
      }
    })()
  } catch (err) {
    // 事务外的 SELECT 检查挡不住多实例并发：两个进程几乎同时判「用户名不存在」，
    // 随后一个 INSERT 撞上 `users.username UNIQUE` → 原本会漏成 500。
    // 兜底转成与前置检查同一个码 2002（响应结构不变）。
    if (err instanceof AppError) throw err
    if ((err as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new AppError(2002, '用户名已被注册')
    }
    throw err
  }

  const token = signToken(result.id, result.role, 0)

  return { token, user: result }
}

/**
 * 登录：校验用户名密码 → 返回 JWT
 */
export function login(input: LoginInput): { token: string; user: UserInfo } {
  const db = getDb()

  const user = db
    .prepare(`SELECT id, username, password_hash, nickname, role, is_active,
                     COALESCE(token_version, 0) AS token_version
              FROM users WHERE username = ?`)
    .get(input.username) as (UserRow & { token_version: number }) | undefined

  if (!user) {
    throw new AppError(1004, '用户名或密码错误')
  }

  if (!user.is_active) {
    throw new AppError(1005, '账号已被禁用')
  }

  const valid = bcrypt.compareSync(input.password, user.password_hash)
  if (!valid) {
    throw new AppError(1004, '用户名或密码错误')
  }

  const token = signToken(user.id, user.role, user.token_version)

  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      role: user.role,
    },
  }
}

/**
 * 获取当前用户信息
 */
export function getUserById(userId: number): UserInfo | null {
  const db = getDb()
  const user = db
    .prepare('SELECT id, username, nickname, role FROM users WHERE id = ? AND is_active = 1')
    .get(userId) as UserInfo | undefined
  return user || null
}

/**
 * 首次启动时创建管理员账户（幂等）
 */
export function ensureAdminUser(): void {
  const db = getDb()
  const admin = db.prepare('SELECT id FROM users WHERE role = ?').get('admin')
  if (admin) return

  if (
    process.env.NODE_ENV === 'production' &&
    PLACEHOLDER_ADMIN_PASSWORDS.includes(config.adminPassword.trim())
  ) {
    throw new Error('[Auth] 生产环境首次创建管理员时禁止使用默认占位 ADMIN_PASSWORD，请显式配置强密码')
  }

  const passwordHash = hashNewPassword(config.adminPassword)
  const result = db
    .prepare(
      `INSERT INTO users (username, password_hash, nickname, role) VALUES (?, ?, '管理员', 'admin')`,
    )
    .run(config.adminUsername, passwordHash)

  const adminId = Number(result.lastInsertRowid)

  // 为管理员也生成默认分类和账户
  insertDefaultExpenseCategories(db, adminId)
  insertDefaultIncomeCategories(db, adminId)
  insertDefaultAccounts(db, adminId)

  console.log(`[Auth] Admin user "${config.adminUsername}" created`)
}

/**
 * 修改密码
 */
export function changePassword(userId: number, oldPassword: string, newPassword: string): { success: boolean; message: string } {
  const db = getDb()

  const user = db
    .prepare('SELECT password_hash FROM users WHERE id = ?')
    .get(userId) as { password_hash: string } | undefined

  if (!user) {
    return { success: false, message: '用户不存在' }
  }

  const valid = bcrypt.compareSync(oldPassword, user.password_hash)
  if (!valid) {
    return { success: false, message: '当前密码错误' }
  }

  const newHash = hashNewPassword(newPassword)
  db.prepare(
    `UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?`,
  ).run(newHash, userId)

  return { success: true, message: '密码修改成功' }
}

/**
 * 管理员重置密码 + 撤销该用户所有 token
 */
export function adminResetPassword(userId: number, newPassword: string): { success: boolean; message: string } {
  const db = getDb()
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(userId)
  if (!user) {
    return { success: false, message: '用户不存在' }
  }
  const newHash = hashNewPassword(newPassword)
  db.prepare(
    `UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?`,
  ).run(newHash, userId)
  return { success: true, message: '密码已重置，旧 token 已失效' }
}

/**
 * 应用错误类
 */
export class AppError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
    this.name = 'AppError'
  }
}
