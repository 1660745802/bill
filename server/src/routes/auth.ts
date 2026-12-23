/**
 * 认证路由 - /api/auth
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { zodResponse } from '../lib/validate.js'
import {
  register,
  login,
  getUserById,
  changePassword,
  issueToken,
  AppError,
  newPasswordSchema,
} from '../services/auth.service.js'
import { authMiddleware } from '../middleware/auth.js'
import { appLog } from '../services/logger.js'

const registerSchema = z.object({
  username: z
    .string()
    .min(3, '用户名至少3个字符')
    .max(20, '用户名最多20个字符')
    .regex(/^[a-zA-Z0-9_]+$/, '用户名只能包含字母、数字和下划线'),
  password: newPasswordSchema,
  invite_code: z.string().min(1, '邀请码不能为空'),
  nickname: z.string().max(20).optional(),
})

const loginSchema = z.object({
  username: z.string().min(1, '用户名不能为空'),
  password: z.string().min(1, '密码不能为空'),
})

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // 限流：注册/登录防爆破
  app.post(
    '/api/auth/register',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = registerSchema.parse(request.body)
        const result = register(body)
        appLog('info', 'auth', `新用户注册: ${body.username}`, { user_id: result.user.id, invite_code: body.invite_code })
        return { code: 0, data: result, message: '' }
      } catch (err) {
        if (err instanceof z.ZodError) {
          reply.code(400)
          return { code: 2000, data: null, ...zodResponse(err) }
        }
        if (err instanceof AppError) {
          reply.code(400)
          return { code: err.code, data: null, message: err.message }
        }
        throw err
      }
    },
  )

  // POST /api/auth/login
  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = loginSchema.parse(request.body)
        const result = login(body)
        appLog('info', 'auth', `用户登录: ${body.username}`, { user_id: result.user.id })
        return { code: 0, data: result, message: '' }
      } catch (err) {
        if (err instanceof z.ZodError) {
          reply.code(400)
          return { code: 2000, data: null, ...zodResponse(err) }
        }
        if (err instanceof AppError) {
          appLog('warn', 'auth', `登录失败: ${(request.body as any)?.username || '?'}`, { reason: err.message })
          reply.code(401)
          return { code: err.code, data: null, message: err.message }
        }
        throw err
      }
    },
  )

  // GET /api/auth/me
  app.get(
    '/api/auth/me',
    { preHandler: authMiddleware },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = getUserById(request.user!.userId)
      if (!user) {
        reply.code(401)
        return { code: 1006, data: null, message: '用户不存在' }
      }
      return { code: 0, data: { user }, message: '' }
    },
  )

  // PUT /api/auth/password - 修改密码
  // 成功后返回新 token：改密会 bump token_version 使旧 token 立即失效，
  // 若不换发则当前设备会被立即踢下线（且用户刚看到“成功”提示）。
  const changePasswordSchema = z.object({
    old_password: z.string().min(1, '请输入当前密码'),
    new_password: newPasswordSchema,
  })

  app.put(
    '/api/auth/password',
    {
      preHandler: authMiddleware,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = changePasswordSchema.parse(request.body)
        const userId = request.user!.userId
        const result = changePassword(userId, body.old_password, body.new_password)
        if (!result.success) {
          reply.code(400)
          return { code: 1007, data: null, message: result.message }
        }
        // 旧 token 已失效，给当前设备换发新 token
        const token = issueToken(userId, request.user!.role)
        return { code: 0, data: { token }, message: '密码修改成功' }
      } catch (err) {
        if (err instanceof z.ZodError) {
          reply.code(400)
          return { code: 2000, data: null, ...zodResponse(err) }
        }
        throw err
      }
    },
  )
}
