/**
 * 交易路由 - /api/transactions
 * 核心业务：创建（批量+幂等）、查询（分页+筛选）、修改、软删除
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { zodResponse } from '../lib/validate.js'
import { authMiddleware } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { matchParse, backfillLanding } from '../lib/parse-landing.js'
import { applyTxn } from '../lib/account-balance.js'
import { pageParam } from '../lib/pagination.js'

/**
 * 用户输入 → LIKE 的「包含」模式，转义通配符。
 *
 * 不转义时 `%` 匹配任意串、`_` 匹配任意单字符：搜「100%」会命中所有含「100」的备注，
 * 搜「a_b」也会命中「axb」。转义符用反斜杠，**调用处的 SQL 必须带 `ESCAPE '\'`**
 * （SQLite 没有默认转义符，只在参数里加反斜杠是无效的）。
 */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

const transactionItemSchema = z.object({
  client_id: z.string().uuid().optional(),
  client_type: z.enum(['web', 'app_android', 'app_ios', 'import_script']).optional().default('web'),
  /* ⚠️ 加值前必须先看 DB 约束：`transactions.source` 在 schema.ts 里有
     `CHECK(source IN ('manual','ai','import_csv','app_notification','ocr','subscription'))`。
     只改这里会 400 变 500（INSERT 撞 CHECK）——要新增来源值必须配一个**重建表**的 migration。
     真实案例：Android 的 Tasker 入口发 `external_intent`，一直 400（该入口 100% 静默失败）。 */
  source: z
    .enum(['manual', 'ai', 'import_csv', 'app_notification', 'ocr', 'subscription'])
    .optional()
    .default('manual'),
  source_detail: z.string().optional(),
  type: z.enum(['expense', 'income', 'transfer']),
  // `.safe()`：`int().positive()` 放过 1e20 这种非安全整数，而 SQLite 列虽然声明
  // INTEGER 也照样把它存成 REAL（实测 typeof='real'）——金额是「一律整数分」的口径，
  // 这里挡掉比事后从统计里发现浮点误差便宜。
  amount: z.number().int().positive('金额必须大于0').safe(),
  category_id: z.number().int().positive().nullable().optional(),
  account_id: z.number().int().positive().optional(),
  target_account_id: z.number().int().positive().nullable().optional(),
  description: z.string().max(200).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须为 YYYY-MM-DD'),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, '时间格式必须为 HH:mm')
    .optional(),
  tags: z.array(z.string()).optional(),
  ai_raw_input: z.string().optional(),
  client_created_at: z.string().optional(),
  /** 默认 confirmed；App 不确定待审候选用 pending 上云，不计入统计与余额，确认后转 confirmed */
  status: z.enum(['confirmed', 'pending']).default('confirmed'),
})

const createTransactionsSchema = z.object({
  // 上限 200：CSV 导入按 100 条分片提交，每片约 20KB，远低于 Fastify 默认
  // 1MB bodyLimit；再大则应走专用导入接口
  items: z.array(transactionItemSchema).min(1, '至少一条交易').max(200, '批量最多200条'),
})

const updateTransactionSchema = z.object({
  type: z.enum(['expense', 'income', 'transfer']).optional(),
  amount: z.number().int().positive().safe().optional(),
  category_id: z.number().int().positive().nullable().optional(),
  account_id: z.number().int().positive().nullable().optional(),
  target_account_id: z.number().int().positive().nullable().optional(),
  description: z.string().max(200).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  tags: z.array(z.string()).optional(),
})

interface TransactionRow {
  id: number
  user_id: number
  client_id: string | null
  [key: string]: unknown
}

export async function transactionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware)

  // POST /api/transactions - 批量创建（支持幂等）
  app.post('/api/transactions', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = createTransactionsSchema.parse(request.body)
      const db = getDb()
      const userId = request.user!.userId

      const created: TransactionRow[] = []
      const duplicates: TransactionRow[] = []

      const insertStmt = db.prepare(`
        INSERT INTO transactions
          (user_id, client_id, client_type, source, source_detail, type, amount,
           category_id, account_id, target_account_id, description, date, time,
           tags, ai_raw_input, client_created_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)

      const findByClientId = db.prepare(
        'SELECT * FROM transactions WHERE user_id = ? AND client_id = ?',
      )

      const insertAll = db.transaction(() => {
        for (const item of body.items) {
          // transfer 类型校验（pending 候选在用户确认前允许暂缺目标账户）
          if (item.type === 'transfer') {
            if (item.status === 'confirmed' && !item.target_account_id) {
              throw new ValidationError('转账类型必须指定目标账户')
            }
            // transfer 不需要分类
            item.category_id = null
          }

          // 校验 category_id 归属当前用户且收支极性与交易类型一致
          if (item.category_id) {
            const cat = db
              .prepare('SELECT id, type FROM categories WHERE id = ? AND user_id = ? AND is_active = 1')
              .get(item.category_id, userId) as { id: number; type: string } | undefined
            if (!cat) {
              throw new ValidationError(`分类 ID ${item.category_id} 不存在或不属于当前用户`)
            }
            if (cat.type !== item.type) {
              throw new ValidationError(`分类 ID ${item.category_id} 类型（${cat.type}）与交易类型（${item.type}）不匹配`)
            }
          }

          // 校验 account_id 归属当前用户
          if (item.account_id) {
            const acc = db
              .prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ? AND is_active = 1')
              .get(item.account_id, userId)
            if (!acc) {
              throw new ValidationError(`账户 ID ${item.account_id} 不存在或不属于当前用户`)
            }
          }

          // 校验 target_account_id 归属当前用户
          if (item.target_account_id) {
            const tacc = db
              .prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ? AND is_active = 1')
              .get(item.target_account_id, userId)
            if (!tacc) {
              throw new ValidationError(`目标账户 ID ${item.target_account_id} 不存在或不属于当前用户`)
            }
          }

          // 幂等检查：若同 client_id 此前以 pending 上云，现在客户端以 confirmed 提交，
          // 则原子晋升为 confirmed 并入账余额（避免重复记账，打通手机待审→确认闭环）。
          if (item.client_id) {
            const existing = findByClientId.get(userId, item.client_id) as TransactionRow | undefined
            if (existing) {
              if (existing.status === 'pending' && item.status === 'confirmed' && existing.deleted_at == null) {
                db.prepare(
                  `UPDATE transactions
                     SET type = ?, amount = ?, category_id = ?, account_id = ?, target_account_id = ?,
                         description = ?, date = ?, time = COALESCE(?, time), tags = ?,
                         status = 'confirmed', updated_at = datetime('now')
                   WHERE id = ? AND user_id = ?`,
                ).run(
                  item.type,
                  item.amount,
                  item.category_id ?? null,
                  item.account_id ?? null,
                  item.target_account_id ?? null,
                  item.description ?? null,
                  item.date,
                  item.time ?? null,
                  JSON.stringify(item.tags || []),
                  existing.id,
                  userId,
                )
                const promoted = db
                  .prepare('SELECT * FROM transactions WHERE id = ?')
                  .get(existing.id) as TransactionRow
                created.push(promoted)
                applyTxn(db, promoted, 1, userId)
                continue
              }
              duplicates.push(existing)
              continue
            }
          }

          const result = insertStmt.run(
            userId,
            item.client_id || null,
            item.client_type,
            item.source,
            item.source_detail || null,
            item.type,
            item.amount,
            item.category_id ?? null,
            item.account_id || null,
            item.target_account_id || null,
            item.description || null,
            item.date,
            item.time || null,
            JSON.stringify(item.tags || []),
            item.ai_raw_input || null,
            item.client_created_at || null,
            item.status,
          )

          const newRow = db
            .prepare('SELECT * FROM transactions WHERE id = ?')
            .get(result.lastInsertRowid) as TransactionRow
          created.push(newRow)

          /* 账户余额跟着账单走：仅 confirmed 账单加减余额（pending 不计入余额与统计）。 */
          if (item.status === 'confirmed') {
            applyTxn(db, newRow, 1, userId)
          }

          /* ═══ 落地关联：服务端自己判断这笔是不是某次 AI 解析的结果 ═══
             不依赖客户端上报——它本来就会把 /ai/parse 返回的 items 原样 POST 过来，
             两边用 (type, amount, date) 指纹对一下就行。
             线上实测：解析→落库 P50 0.2 分钟，指纹命中率 70%，命中里 92% 唯一。
             关联成功后回填 ai_raw_input（原始通知文本）与 ai_parse_logs.final_items，
             至此「AI 抽的数到底进没进账本」变成一个可查的事实。              */
          const landed = matchParse(userId, {
            type: item.type,
            amount: item.amount,
            date: item.date,
          })
          if (landed) {
            const logRow = db
              .prepare('SELECT parsed_items FROM ai_parse_logs WHERE id = ? AND user_id = ?')
              .get(landed.logId, userId) as { parsed_items: string | null } | undefined
            let finalItems: unknown[] = []
            if (logRow?.parsed_items) {
              try { finalItems = JSON.parse(logRow.parsed_items) } catch { /* 坏 JSON 不阻塞写入 */ }
            }
            backfillLanding(Number(result.lastInsertRowid), landed.logId, landed.rawInput, finalItems)
          }
        }
      })

      insertAll()

      /* 这里曾经算一遍当月预算超支并随响应返回 budget_warnings，已删除：
         产出后全仓库无任何消费方——Web 前端不读，Android App 的
         CreateTransactionResponse 只声明 created/duplicates 两个字段（Moshi
         静默忽略多余字段），docs/server/API.md 也没收录它，等于从没进过契约。
         而且它本身有缺陷：预警按 created 数组里**第一笔**的月份算就break，
         一次批量若跨月，另一个月的预警会被静默丢掉。

         预算预警的活机制是 GET /api/stats/dashboard 的 alerts[]（type=
         'budget_warning'），那一套有消费方、有测试，且复用同一份 budget_progress。
         顺带省掉每次建单都要跑的两条 SQL。 */
      return { code: 0, data: { created, duplicates }, message: '' }
    } catch (err) {
      if (err instanceof z.ZodError) {
        reply.code(400)
        return { code: 2000, data: null, ...zodResponse(err) }
      }
      if (err instanceof ValidationError) {
        reply.code(400)
        return { code: 2003, data: null, message: err.message }
      }
      throw err
    }
  })

  // GET /api/transactions - 查询流水列表
  app.get('/api/transactions', async (request: FastifyRequest) => {
    const db = getDb()
    const userId = request.user!.userId
    const query = request.query as {
      page?: string
      page_size?: string
      start_date?: string
      end_date?: string
      type?: string
      category_id?: string
      account_id?: string
      keyword?: string
      tag?: string
      status?: string
    }

    const page = pageParam(query.page, 1, Number.MAX_SAFE_INTEGER)
    const pageSize = pageParam(query.page_size, 20, 100)
    const offset = (page - 1) * pageSize

    const statusClause =
      query.status === 'pending'
        ? "t.status = 'pending'"
        : query.status === 'all'
          ? "t.status IN ('confirmed', 'pending')"
          : "t.status = 'confirmed'"
    let whereClauses = ['t.user_id = ?', statusClause, 't.deleted_at IS NULL']
    const params: unknown[] = [userId]

    if (query.start_date) {
      whereClauses.push('t.date >= ?')
      params.push(query.start_date)
    }
    if (query.end_date) {
      whereClauses.push('t.date <= ?')
      params.push(query.end_date)
    }
    if (query.type) {
      whereClauses.push('t.type = ?')
      params.push(query.type)
    }
    if (query.category_id === '0') {
      whereClauses.push('t.category_id IS NULL')
    } else if (query.category_id) {
      whereClauses.push('t.category_id = ?')
      params.push(Number(query.category_id))
    }
    if (query.account_id) {
      whereClauses.push('(t.account_id = ? OR t.target_account_id = ?)')
      params.push(Number(query.account_id), Number(query.account_id))
    }
    if (query.keyword) {
      /* LIKE 的通配符要转义：搜「100%」或「a_b」时 `%`/`_` 会被当成通配符，
         于是「100%」匹配到所有含「100」的记录——用户看到的是「搜不准」。
         转义字符用反斜杠，必须同时写 `ESCAPE '\'` 才生效（SQLite 默认没有转义字符）。 */
      whereClauses.push("(t.description LIKE ? ESCAPE '\\')")
      params.push(`%${escapeLike(query.keyword)}%`)
    }
    if (query.tag) {
      // tags 字段是 JSON 数组字符串，转义 LIKE 通配符防误匹配
      whereClauses.push("t.tags LIKE ? ESCAPE '\\'")
      params.push(`%"${escapeLike(query.tag)}"%`)
    }

    const whereStr = whereClauses.join(' AND ')

    // 总数
    const countResult = db
      .prepare(`SELECT COUNT(*) as total FROM transactions t WHERE ${whereStr}`)
      .get(...params) as { total: number }

    // 列表（关联分类和账户名称）
    const items = db
      .prepare(
        `SELECT t.*,
                c.name as category_name, c.icon as category_icon,
                a.name as account_name,
                ta.name as target_account_name
         FROM transactions t
         LEFT JOIN categories c ON t.category_id = c.id
         LEFT JOIN accounts a ON t.account_id = a.id
         LEFT JOIN accounts ta ON t.target_account_id = ta.id
         WHERE ${whereStr}
         /* id 兵底：created_at 是秒级（datetime('now')），自动入账和批量导入
            常出现同秒多条——只按 date+created_at 排序时顺序不稳定，
            翻页会漏行/重复行。id 单调递增，是天然的稳定序。
            （模板字符串里不要写反引号，会截断 SQL。） */
         ORDER BY t.date DESC, t.created_at DESC, t.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset)

    return {
      code: 0,
      data: { items, total: countResult.total, page, page_size: pageSize },
      message: '',
    }
  })

  // GET /api/transactions/tags - 获取用户所有标签
  app.get('/api/transactions/tags', async (request: FastifyRequest) => {
    const db = getDb()
    const userId = request.user!.userId

    // 从所有交易的 tags 字段中提取去重标签
    const rows = db
      .prepare(
        `SELECT DISTINCT tags FROM transactions
         WHERE user_id = ? AND tags != '[]' AND tags IS NOT NULL
           AND status = 'confirmed' AND deleted_at IS NULL`,
      )
      .all(userId) as Array<{ tags: string }>

    const tagSet = new Set<string>()
    for (const row of rows) {
      try {
        const arr = JSON.parse(row.tags)
        if (Array.isArray(arr)) {
          arr.forEach((t: string) => { if (t) tagSet.add(t) })
        }
      } catch { /* ignore */ }
    }

    return { code: 0, data: { items: Array.from(tagSet).sort() }, message: '' }
  })

  // GET /api/transactions/trash - 查询已删除记录
  app.get('/api/transactions/trash', async (request: FastifyRequest) => {
    const db = getDb()
    const userId = request.user!.userId
    const query = request.query as { page?: string; page_size?: string }

    const page = pageParam(query.page, 1, Number.MAX_SAFE_INTEGER)
    const pageSize = pageParam(query.page_size, 20, 100)
    const offset = (page - 1) * pageSize

    const countResult = db
      .prepare(
        `SELECT COUNT(*) as total FROM transactions WHERE user_id = ? AND deleted_at IS NOT NULL`,
      )
      .get(userId) as { total: number }

    const items = db
      .prepare(
        `SELECT t.*,
                c.name as category_name, c.icon as category_icon,
                a.name as account_name,
                ta.name as target_account_name
         FROM transactions t
         LEFT JOIN categories c ON t.category_id = c.id
         LEFT JOIN accounts a ON t.account_id = a.id
         LEFT JOIN accounts ta ON t.target_account_id = ta.id
         WHERE t.user_id = ? AND t.deleted_at IS NOT NULL
         /* 同秒删除（批量删）靠 id 兵底，否则翻页顺序不稳定（同列表页口径） */
         ORDER BY t.deleted_at DESC, t.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(userId, pageSize, offset)

    return {
      code: 0,
      data: { items, total: countResult.total, page, page_size: pageSize },
      message: '',
    }
  })

  // POST /api/transactions/:id/restore - 恢复已删除记录
  app.post('/api/transactions/:id/restore', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    const db = getDb()
    const userId = request.user!.userId

    // 恢复前先取旧值：软删时已经把余额减掉了，这里要加回去。
    // 必须**先读后写**，否则 deleted_at 一改就查不到了。
    const before = db
      .prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL')
      .get(Number(id), userId) as TransactionRow | undefined

    // 事务：UPDATE 与余额回补要么都成，要么都不做
    const ok = db.transaction(() => {
      const result = db
        .prepare(
          "UPDATE transactions SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL",
        )
        .run(Number(id), userId)
      if (result.changes === 0) return false
      if (before) applyTxn(db, before, 1, userId)
      return true
    })()

    if (!ok) {
      reply.code(404)
      return { code: 3002, data: null, message: '记录不存在或未被删除' }
    }

    return { code: 0, data: null, message: '交易已恢复' }
  })

  // DELETE /api/transactions/:id/permanent - 永久删除
  app.delete('/api/transactions/:id/permanent', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    const db = getDb()
    const userId = request.user!.userId

    const result = db
      .prepare(
        'DELETE FROM transactions WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL',
      )
      .run(Number(id), userId)

    if (result.changes === 0) {
      reply.code(404)
      return { code: 3002, data: null, message: '记录不存在或未被删除' }
    }

    return { code: 0, data: null, message: '交易已永久删除' }
  })

  // GET /api/transactions/:id - 单条详情
  app.get('/api/transactions/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    const db = getDb()
    const userId = request.user!.userId

    const transaction = db
      .prepare(
        `SELECT t.*,
                c.name as category_name, c.icon as category_icon,
                a.name as account_name,
                ta.name as target_account_name
         FROM transactions t
         LEFT JOIN categories c ON t.category_id = c.id
         LEFT JOIN accounts a ON t.account_id = a.id
         LEFT JOIN accounts ta ON t.target_account_id = ta.id
         WHERE t.id = ? AND t.user_id = ? AND t.deleted_at IS NULL`,
      )
      .get(Number(id), userId)

    if (!transaction) {
      reply.code(404)
      return { code: 3002, data: null, message: '交易记录不存在' }
    }

    return { code: 0, data: transaction, message: '' }
  })

  // PUT /api/transactions/:id - 修改交易
  app.put('/api/transactions/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = request.params as { id: string }
      const body = updateTransactionSchema.parse(request.body)
      const db = getDb()
      const userId = request.user!.userId

      const existing = db
        .prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
        .get(Number(id), userId) as any
      if (!existing) {
        reply.code(404)
        return { code: 3002, data: null, message: '交易记录不存在' }
      }

      /* 归属校验：POST 有，PUT 原来没有。
         漏了它 + applyTxn 不按 user 过滤 ⇒ 用户 A 可以把自己的账单指向
         用户 B 的账户，直接把 B 的余额改掉。 */
      for (const [field, label] of [['account_id', '账户'], ['target_account_id', '目标账户']] as const) {
        const val = (body as any)[field]
        if (val === undefined || val === null) continue
        const acc = db
          .prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ? AND is_active = 1')
          .get(val, userId)
        if (!acc) {
          throw new ValidationError(`${label} ID ${val} 不存在或不属于当前用户`)
        }
      }

      const nextType = body.type ?? (existing as { type: string }).type
      const nextCategoryId =
        nextType === 'transfer'
          ? null
          : body.category_id !== undefined
            ? body.category_id
            : (existing as { category_id: number | null }).category_id

      if (nextCategoryId != null) {
        const categoryChanged =
          body.category_id !== undefined &&
          body.category_id !== (existing as { category_id: number | null }).category_id
        const typeChanged = body.type !== undefined && body.type !== (existing as { type: string }).type
        if (categoryChanged) {
          const cat = db
            .prepare('SELECT id, type FROM categories WHERE id = ? AND user_id = ? AND is_active = 1')
            .get(nextCategoryId, userId) as { id: number; type: string } | undefined
          if (!cat) {
            throw new ValidationError(`分类 ID ${nextCategoryId} 不存在或不属于当前用户`)
          }
          if (cat.type !== nextType) {
            throw new ValidationError(`分类 ID ${nextCategoryId} 类型（${cat.type}）与交易类型（${nextType}）不匹配`)
          }
        } else if (typeChanged) {
          const cat = db
            .prepare('SELECT id, type FROM categories WHERE id = ? AND user_id = ?')
            .get(nextCategoryId, userId) as { id: number; type: string } | undefined
          if (cat && cat.type !== nextType) {
            throw new ValidationError(`切换交易类型为 ${nextType} 时需选择对应类型的分类`)
          }
        }
      }

      /* 类型与目标账户的一致性。
         PUT 是部分更新，客户端只改金额时不会重传 target_account_id，所以必须按
         **合并后的状态**判。POST 强制「transfer 必须有目标账户」，这里漏了的话
         就能把一笔支出改成 transfer 而不给目标账户：`applyTxn` 只扣源账户、
         目标不增，净资产凭空少一笔（Web 编辑弹窗也确实能这样提交）。 */
      const nextTarget =
        nextType !== 'transfer'
          ? null
          : body.target_account_id !== undefined
            ? body.target_account_id
            : (existing as { target_account_id: number | null }).target_account_id
      if (nextType === 'transfer' && !nextTarget) {
        throw new ValidationError('转账类型必须指定目标账户')
      }

      const updates: string[] = []
      const params: unknown[] = []

      if (body.type !== undefined) { updates.push('type = ?'); params.push(body.type) }
      if (body.amount !== undefined) { updates.push('amount = ?'); params.push(body.amount) }
      if (nextType === 'transfer' && (existing as { category_id: number | null }).category_id !== null) {
        updates.push('category_id = ?')
        params.push(null)
      } else if (body.category_id !== undefined) {
        updates.push('category_id = ?')
        params.push(nextType === 'transfer' ? null : body.category_id)
      }
      if (body.account_id !== undefined) { updates.push('account_id = ?'); params.push(body.account_id) }
      if (nextType !== 'transfer' && (existing as { target_account_id: number | null }).target_account_id !== null) {
        updates.push('target_account_id = ?')
        params.push(null)
      } else if (body.target_account_id !== undefined) {
        updates.push('target_account_id = ?')
        params.push(nextType === 'transfer' ? body.target_account_id : null)
      }
      if (body.description !== undefined) { updates.push('description = ?'); params.push(body.description) }
      if (body.date !== undefined) { updates.push('date = ?'); params.push(body.date) }
      if (body.time !== undefined) { updates.push('time = ?'); params.push(body.time) }
      if (body.tags !== undefined) { updates.push('tags = ?'); params.push(JSON.stringify(body.tags)) }

      if (updates.length === 0) {
        reply.code(400)
        return { code: 2000, data: null, message: '没有需要更新的字段' }
      }

      // 应用层写入 updated_at
      updates.push("updated_at = datetime('now')")
      params.push(Number(id), userId)

      /* 余额跟着账单走：先把旧值从原账户撤回，再把新值应用到新账户。
         改金额、改类型、改归属账户都会走到这里——少一步余额就飘了。
         整段包在事务里：UPDATE 成功但 applyTxn 失败会留下「交易已改、余额没改」
         的半状态，而且没法回滚。 */
      db.transaction(() => {
        db.prepare(
          `UPDATE transactions SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`,
        ).run(...params)
        const next = db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(id))
        applyTxn(db, existing, -1, userId)
        applyTxn(db, next, 1, userId)
      })()

      const transaction = db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(id))
      return { code: 0, data: transaction, message: '' }
    } catch (err) {
      if (err instanceof z.ZodError) {
        reply.code(400)
        return { code: 2000, data: null, ...zodResponse(err) }
      }
      if (err instanceof ValidationError) {
        reply.code(400)
        return { code: 2003, data: null, message: err.message }
      }
      throw err
    }
  })

  // POST /api/transactions/pending/confirm-all - 一键确认全部待确认候选
  app.post('/api/transactions/pending/confirm-all', async (request: FastifyRequest) => {
    const db = getDb()
    const userId = request.user!.userId

    const confirmedCount = db.transaction(() => {
      const pendingRows = db
        .prepare(
          `SELECT * FROM transactions
           WHERE user_id = ? AND status = 'pending' AND deleted_at IS NULL`,
        )
        .all(userId) as TransactionRow[]

      let count = 0
      const promote = db.prepare(
        `UPDATE transactions SET status = 'confirmed', updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND status = 'pending'`,
      )
      for (const row of pendingRows) {
        // 缺目标账户的转账候选不能直接批量入账，跳过留给人工编辑
        if (row.type === 'transfer' && !row.target_account_id) continue
        const info = promote.run(row.id, userId)
        if (info.changes > 0) {
          applyTxn(db, { ...row, status: 'confirmed' }, 1, userId)
          count++
        }
      }
      return count
    })()

    return { code: 0, data: { confirmed: confirmedCount }, message: `已确认 ${confirmedCount} 笔交易` }
  })

  // POST /api/transactions/:id/confirm - 确认单笔待确认候选（可附带修改字段）
  app.post('/api/transactions/:id/confirm', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = request.params as { id: string }
      const body = request.body ? updateTransactionSchema.parse(request.body) : {}
      const db = getDb()
      const userId = request.user!.userId

      const existing = db
        .prepare(
          `SELECT * FROM transactions
           WHERE id = ? AND user_id = ? AND status = 'pending' AND deleted_at IS NULL`,
        )
        .get(Number(id), userId) as any
      if (!existing) {
        reply.code(404)
        return { code: 3002, data: null, message: '待确认交易不存在或已确认' }
      }

      const nextType = body.type ?? existing.type
      const nextTarget =
        nextType !== 'transfer'
          ? null
          : body.target_account_id !== undefined
            ? body.target_account_id
            : existing.target_account_id
      if (nextType === 'transfer' && !nextTarget) {
        throw new ValidationError('转账类型必须指定目标账户')
      }

      for (const [field, label] of [['account_id', '账户'], ['target_account_id', '目标账户']] as const) {
        const val = (body as any)[field]
        if (val === undefined || val === null) continue
        const acc = db
          .prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ? AND is_active = 1')
          .get(val, userId)
        if (!acc) throw new ValidationError(`${label} ID ${val} 不存在或不属于当前用户`)
      }

      const nextCat =
        nextType === 'transfer'
          ? null
          : body.category_id !== undefined
            ? body.category_id
            : existing.category_id
      if (nextCat != null && body.category_id !== undefined) {
        const cat = db
          .prepare('SELECT id, type FROM categories WHERE id = ? AND user_id = ? AND is_active = 1')
          .get(nextCat, userId) as { id: number; type: string } | undefined
        if (!cat) throw new ValidationError(`分类 ID ${nextCat} 不存在或不属于当前用户`)
        if (cat.type !== nextType) {
          throw new ValidationError(`分类 ID ${nextCat} 类型（${cat.type}）与交易类型（${nextType}）不匹配`)
        }
      }

      const confirmed = db.transaction(() => {
        db.prepare(
          `UPDATE transactions
             SET type = ?, amount = ?, category_id = ?, account_id = ?, target_account_id = ?,
                 description = ?, date = ?, time = ?, tags = ?, status = 'confirmed',
                 updated_at = datetime('now')
           WHERE id = ? AND user_id = ?`,
        ).run(
          nextType,
          body.amount ?? existing.amount,
          nextCat,
          body.account_id !== undefined ? body.account_id : existing.account_id,
          nextTarget,
          body.description !== undefined ? body.description : existing.description,
          body.date ?? existing.date,
          body.time !== undefined ? body.time : existing.time,
          body.tags !== undefined ? JSON.stringify(body.tags) : existing.tags,
          Number(id),
          userId,
        )
        const updated = db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(id))
        applyTxn(db, updated, 1, userId)
        return updated
      })()

      return { code: 0, data: confirmed, message: '已确认入账' }
    } catch (err) {
      if (err instanceof z.ZodError) {
        reply.code(400)
        return { code: 2000, data: null, ...zodResponse(err) }
      }
      if (err instanceof ValidationError) {
        reply.code(400)
        return { code: 2003, data: null, message: err.message }
      }
      throw err
    }
  })

  // DELETE /api/transactions/:id - 软删除
  app.delete('/api/transactions/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    const db = getDb()
    const userId = request.user!.userId

    // 软删前取旧值，删完把余额减回去。
    const before = db
      .prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
      .get(Number(id), userId) as TransactionRow | undefined

    // 事务：软删与余额回退要么都成，要么都不做
    const ok = db.transaction(() => {
      const result = db
        .prepare(
          "UPDATE transactions SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
        )
        .run(Number(id), userId)
      if (result.changes === 0) return false
      if (before) applyTxn(db, before, -1, userId)
      return true
    })()

    if (!ok) {
      reply.code(404)
      return { code: 3002, data: null, message: '交易记录不存在' }
    }

    return { code: 0, data: null, message: '交易已删除' }
  })
}

class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
  }
}
