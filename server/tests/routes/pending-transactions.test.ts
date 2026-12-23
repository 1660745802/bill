import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp, teardownApp, createUser, authHeaders } from '../helpers.js'

describe('Pending Transactions Cloud Sync & Confirmation', () => {
  let app: FastifyInstance
  let token: string
  let accountId: number
  let expenseCatId: number

  beforeAll(async () => {
    app = await buildApp()
    token = await createUser(app, 'pendinguser')
    const accRes = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/accounts', headers: authHeaders(token) })).payload,
    )
    accountId = accRes.data.items[0].id
    await app.inject({
      method: 'PUT',
      url: `/api/accounts/${accountId}`,
      headers: authHeaders(token),
      payload: { current_balance: 100000 },
    })
    const catRes = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/categories', headers: authHeaders(token) })).payload,
    )
    expenseCatId = catRes.data.items.find((c: any) => c.type === 'expense').id
  })

  afterAll(async () => {
    await teardownApp(app)
  })

  const getBalance = async () => {
    const res = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/accounts', headers: authHeaders(token) })).payload,
    )
    return res.data.items.find((a: any) => a.id === accountId).current_balance as number
  }

  it('pending 候选不计入余额与默认流水，且可按 status=pending 查出', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: authHeaders(token),
      payload: {
        items: [{
          client_id: '11111111-1111-4111-8111-111111111111',
          type: 'expense',
          amount: 3500,
          category_id: expenseCatId,
          account_id: accountId,
          description: '待确认咖啡',
          date: '2026-10-12',
          status: 'pending',
        }],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.payload).data.created[0].status).toBe('pending')
    expect(await getBalance()).toBe(100000)

    const confirmedList = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/transactions', headers: authHeaders(token) })).payload,
    ).data.items
    expect(confirmedList).toHaveLength(0)

    const pendingList = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/transactions?status=pending', headers: authHeaders(token) })).payload,
    ).data.items
    expect(pendingList).toHaveLength(1)
    expect(pendingList[0].description).toBe('待确认咖啡')
  })

  it('同一 client_id 以 confirmed 再次提交会原子晋升并扣减余额（无重复记录）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: authHeaders(token),
      payload: {
        items: [{
          client_id: '11111111-1111-4111-8111-111111111111',
          type: 'expense',
          amount: 3500,
          category_id: expenseCatId,
          account_id: accountId,
          description: '已确认咖啡',
          date: '2026-10-12',
          status: 'confirmed',
        }],
      },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.data.created).toHaveLength(1)
    expect(body.data.duplicates).toHaveLength(0)
    expect(body.data.created[0].status).toBe('confirmed')
    expect(await getBalance()).toBe(96500)

    const pendingList = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/transactions?status=pending', headers: authHeaders(token) })).payload,
    ).data.items
    expect(pendingList).toHaveLength(0)
  })

  it('POST /api/transactions/:id/confirm 与 /pending/confirm-all 可在 Web 端审核确认并更新余额', async () => {
    const created = JSON.parse(
      (await app.inject({
        method: 'POST',
        url: '/api/transactions',
        headers: authHeaders(token),
        payload: {
          items: [
            { client_id: '22222222-2222-4222-8222-222222222222', type: 'expense', amount: 2000, account_id: accountId, description: '打车', date: '2026-10-13', status: 'pending' },
            { client_id: '33333333-3333-4333-8333-333333333333', type: 'expense', amount: 1500, account_id: accountId, description: '早餐', date: '2026-10-13', status: 'pending' },
          ],
        },
      })).payload,
    ).data.created
    expect(await getBalance()).toBe(96500)

    const single = await app.inject({
      method: 'POST',
      url: `/api/transactions/${created[0].id}/confirm`,
      headers: authHeaders(token),
      payload: { category_id: expenseCatId, description: '打车去机场' },
    })
    expect(single.statusCode).toBe(200)
    expect(JSON.parse(single.payload).data.status).toBe('confirmed')
    expect(await getBalance()).toBe(94500)

    const batch = await app.inject({
      method: 'POST',
      url: '/api/transactions/pending/confirm-all',
      headers: authHeaders(token),
    })
    expect(batch.statusCode).toBe(200)
    expect(JSON.parse(batch.payload).data.confirmed).toBe(1)
    expect(await getBalance()).toBe(93000)
  })
})
