/**
 * 账户路由 - /api/accounts
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { zodResponse } from '../lib/validate.js'
import { authMiddleware } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { setManualBalance, BalanceWriteRejected } from '../lib/account-balance.js'

const createAccountSchema = z.object({
  name: z.string().min(1, '账户名称不能为空').max(20, '账户名称最多20个字符'),
  type: z
    .enum(['cash', 'wechat', 'alipay', 'bank', 'credit', 'other'])
    .optional()
    .default('other'),
  icon: z.string().max(10).optional(),
  initial_balance: z.number().int().optional().default(0),
  sort_order: z.number().int().min(0).optional(),
  /**
   * 账户类型（活期/定期/理财投资/信用卡/…）。
   *
   * 之前这里**不接受** asset_type，于是"新建一个证券账户"只能建成普通活期，
   * 再去资产页的展开行里改一次类型——同一个设置两个入口，而且第二个藏得最深。
   * 现在一次就能建对。
   */
  asset_type: z
    .enum(['liquid', 'savings', 'investment', 'credit', 'loan', 'property', 'other'])
    .optional(),
})

const updateAccountSchema = z.object({
  name: z.string().min(1).max(20).optional(),
  type: z.enum(['cash', 'wechat', 'alipay', 'bank', 'credit', 'other']).optional(),
  icon: z.string().max(10).optional(),
  initial_balance: z.number().int().optional(),
  asset_type: z
    .enum(['liquid', 'savings', 'investment', 'credit', 'loan', 'property', 'other'])
    .optional(),
  current_balance: z.number().int().optional(), // 017 起即 accounts.balance：用户改它 = 手填修正 = 覆盖
  sort_order: z.number().int().min(0).optional(),
  is_active: z.number().int().min(0).max(1).optional(),
})

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware)

  // GET /api/accounts - 获取账户列表（含计算余额）
  app.get('/api/accounts', async (request: FastifyRequest) => {
    const db = getDb()
    const userId = request.user!.userId

    const query = request.query as { include_inactive?: string }
    let whereClause = 'a.user_id = ?'
    if (query.include_inactive !== '1') {
      whereClause += ' AND a.is_active = 1'
    }

    const accounts = db
      .prepare(
        `SELECT
          a.*,
          a.balance AS current_balance
        FROM accounts a
        WHERE ${whereClause}
        ORDER BY a.sort_order ASC, a.id ASC`,
      )
      .all(userId)

    return { code: 0, data: { items: accounts }, message: '' }
  })

  // POST /api/accounts - 创建账户
  app.post('/api/accounts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = createAccountSchema.parse(request.body)
      const db = getDb()
      const userId = request.user!.userId

      const result = db
        .prepare(
          `INSERT INTO accounts
             (user_id, name, type, icon, initial_balance, balance, balance_as_of_txn_id, sort_order, asset_type)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId, body.name, body.type, body.icon || '💳',
          body.initial_balance,
          body.initial_balance,
          // 基准线 = 0：还没有任何流水参与过。
          // 期初余额是「从一开始就这么多」而非手动修正，所以补录的历史账单
          // （哪怕业务日期在过去）也必须能加减余额。
          0,
          body.sort_order || 0,
          body.asset_type ?? null,
        )

      const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(result.lastInsertRowid)
      return { code: 0, data: account, message: '' }
    } catch (err) {
      if (err instanceof z.ZodError) {
        reply.code(400)
        return { code: 2000, data: null, ...zodResponse(err) }
      }
      if ((err as any)?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        reply.code(400)
        return { code: 3001, data: null, message: '账户名称已存在' }
      }
      throw err
    }
  })

  // PUT /api/accounts/:id - 修改账户
  app.put('/api/accounts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = request.params as { id: string }
      const body = updateAccountSchema.parse(request.body)
      const db = getDb()
      const userId = request.user!.userId

      /**
       * 整个请求包在一个事务里：**改余额（含快照凭证）与改其它字段同生共死。**
       *
       * 之前这里是三段独立的写，而手填余额排在最前面：
       * 一次请求同时改余额 + 把名字改成已存在的名字 → 改名字撞
       * UNIQUE(user_id, name) 抛错，客户端拿到 500，
       * 但**余额已经被覆盖成新值、快照凭证行也已经写进去了**。
       * 实测过：500 的同时 balance 从 0 变成 88888，快照表里也多了那一行。
       *
       * 现在 setManualBalance 自己带事务（被本层包住时自动退化成 SAVEPOINT，
       * 随本事务一起回滚），而本层的 UPDATE 也在同一个事务里，两半都保住了。
       *
       * 因此「改名撞重名」不再是半改状态：异常先让整个事务回滚，再由下面的
       * catch 统一转成 400/3001（与 POST /api/accounts 完全一致）。
       */
      const outcome = db.transaction(() => {
        const existing = db
          .prepare('SELECT id, is_active FROM accounts WHERE id = ? AND user_id = ?')
          .get(Number(id), userId) as { id: number; is_active: number } | undefined
        if (!existing) {
          return { status: 404, body: { code: 3002, data: null, message: '账户不存在' } }
        }
        /**
         * 「本次请求结束后」账户是否活跃。余额写入按它判，而不是按库里的旧值——
         * 否则一次请求就能「先写余额、再把自己停用」（审查 MAJOR-1）。
         */
        const effectiveActive = body.is_active ?? existing.is_active

        const updates: string[] = []
        const params: unknown[] = []

        if (body.name !== undefined) { updates.push('name = ?'); params.push(body.name) }
        if (body.type !== undefined) { updates.push('type = ?'); params.push(body.type) }
        if (body.icon !== undefined) { updates.push('icon = ?'); params.push(body.icon) }
        if (body.sort_order !== undefined) { updates.push('sort_order = ?'); params.push(body.sort_order) }
        if (body.is_active !== undefined) { updates.push('is_active = ?'); params.push(body.is_active) }
        if (body.asset_type !== undefined) { updates.push('asset_type = ?'); params.push(body.asset_type) }

        // 处理余额设置：旧客户端传 current_balance（它屏幕上显示的那个数）。
        // 017 之后它就是 `accounts.balance`——用户改它 = 手填修正 = **覆盖**。
        //
        // 旧逻辑是「目标余额 − 流水净影响 = initial_balance」，那是反向推导，
        // 会把 551 笔无归属流水的影响错算进来，而且和手填快照打架。
        if (body.current_balance !== undefined) {
          // 覆盖即刷新基线到此刻。此刻之前就存在的账单已经烤进这个数里了。
          // 走 setManualBalance（upsert 快照）：之前这里用裸 INSERT，
          // 同一天改第二次余额会撞 UNIQUE(user_id, account_id, snapshot_date) → 500，
          // 而且它在 UPDATE 之前执行，所以余额一点没改就失败了。
          setManualBalance(db, userId, Number(id), body.current_balance, { requireActive: effectiveActive })
        } else if (body.initial_balance !== undefined) {
          // 017 之后 balance 才是读取端唯一真源。**必须走 setManualBalance**：
          // 直接覆盖 balance 而不推进基准线，会把「基准线之后已生效的账单」抹掉，
          // 而那些账单之后被删除时又会被再减一次 → 永久差额。
          setManualBalance(db, userId, Number(id), body.initial_balance, { requireActive: effectiveActive })
          updates.push('initial_balance = ?')
          params.push(body.initial_balance)
        }

        if (updates.length === 0 && body.current_balance === undefined) {
          return { status: 400, body: { code: 2000, data: null, message: '没有需要更新的字段' } }
        }

        // 余额已由 setManualBalance 直接落库；其余字段（名字/图标/排序…）在这里更新。
        // 两者必须能各走各的：只传 current_balance 时 updates 本来就是空的。
        if (updates.length > 0) {
          params.push(Number(id), userId)
          db.prepare(`UPDATE accounts SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(
            ...params,
          )
        }

        const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(id))
        return { status: 200, body: { code: 0, data: account, message: '' } }
      })()

      if (outcome.status !== 200) reply.code(outcome.status)
      return outcome.body
    } catch (err) {
      if (err instanceof z.ZodError) {
        reply.code(400)
        return { code: 2000, data: null, ...zodResponse(err) }
      }
      /**
       * 手填余额被 module 拒收（D3）：停用账户 / 不属于当前用户。
       * 必须在这里翻成 4xx —— 否则抛出的异常会一路穿透成 500，
       * 「这个账户已停用」会变成「服务器错误」，用户完全看不懂。
       * 与 `PUT /assets/snapshots` 的 2001 同一套错误码，两条入口口径一致。
       */
      if (err instanceof BalanceWriteRejected) {
        reply.code(400)
        return { code: 2001, data: null, message: err.message }
      }
      // 改名撞 UNIQUE(user_id, name)：与 POST /api/accounts 用同一套错误，
      // 不再把 SQLite 的 "UNIQUE constraint failed: …" 当 500 透给客户端。
      // 走到这里时事务已经回滚（异常是从 db.transaction 里抛出来的），
      // 所以余额、快照、名字都是改动前的状态。
      if ((err as any)?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        reply.code(400)
        return { code: 3001, data: null, message: '账户名称已存在' }
      }
      throw err
    }
  })

  // DELETE /api/accounts/:id - 删除账户
  //
  // 用户口径是「增加和删除」，不是「停用和启用」——"停用"那个说法暗示账户
  // 还停在某个中间状态，而实际语义就是「它不在我的账户列表里了」。
  //
  // 删什么、留什么：
  //   删 · 账户本身（软删 is_active=0，可还原）
  //   删 · 该账户的余额快照（asset_snapshots）——账户的派生数据
  //   删 · 该账户的持仓（investments）——同上，留着会让净值曲线把已删账户算回去
  //   留 · **流水（transactions）**。流水是账本事实，不是账户的附属品；
  //        而且 transactions 上有到 accounts 的真实外键
  //        （db/index.ts 开了 foreign_keys = ON），删账户会直接报
  //        SQLITE_CONSTRAINT_FOREIGNKEY。用户明确说过「账单没漏就行」——
  //        账单优先级高于账户列表整洁。
  app.delete('/api/accounts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    const db = getDb()
    const userId = request.user!.userId

    const owned = db
      .prepare('SELECT id, name FROM accounts WHERE id = ? AND user_id = ?')
      .get(Number(id), userId) as { id: number; name: string } | undefined
    if (!owned) {
      reply.code(404)
      return { code: 3002, data: null, message: '账户不存在' }
    }

    const result = db.transaction(() => {
      // 流水**只统计不删除**：让前端能如实告诉用户
      // 「N 笔账单会保留，但不再计入余额」
      const txns = db
        .prepare(`SELECT count(*) c FROM transactions
                   WHERE user_id = ? AND (account_id = ? OR target_account_id = ?)`)
        .get(userId, Number(id), Number(id)) as { c: number }

      // 软删除账户与名下持仓（保留历史快照，读模型均已按 accounts.is_active=1 过滤），
      // 保证用户误删后点「还原」能无损恢复持仓与历史曲线，不再静默清零资产数据。
      db.prepare('UPDATE investments SET is_active = 0 WHERE account_id = ? AND user_id = ?')
        .run(Number(id), userId)
      db.prepare('UPDATE accounts SET is_active = 0 WHERE id = ? AND user_id = ?')
        .run(Number(id), userId)

      return { transactions: txns.c }
    })()

    return {
      code: 0,
      data: result,
      message: result.transactions > 0
        ? `已删除「${owned.name}」${result.transactions} 笔账单保留，但不再计入余额`
        : `已删除「${owned.name}」`,
    }
  })

  // POST /api/accounts/:id/restore - 还原误删的账户（连同被软删的持仓一并恢复）
  app.post('/api/accounts/:id/restore', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    const db = getDb()
    const userId = request.user!.userId

    const changes = db.transaction(() => {
      const result = db
        .prepare('UPDATE accounts SET is_active = 1 WHERE id = ? AND user_id = ? AND is_active = 0')
        .run(Number(id), userId)
      if (result.changes > 0) {
        db.prepare('UPDATE investments SET is_active = 1 WHERE account_id = ? AND user_id = ?')
          .run(Number(id), userId)
      }
      return result.changes
    })()

    if (changes === 0) {
      reply.code(404)
      return { code: 3002, data: null, message: '账户不存在或未被删除' }
    }
    return { code: 0, data: null, message: '账户已还原' }
  })
}
