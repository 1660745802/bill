import type { FastifyInstance } from 'fastify'
import { authRoutes } from './auth.js'
import { categoryRoutes } from './category.js'
import { accountRoutes } from './account.js'
import { transactionRoutes } from './transaction.js'
import { aiRoutes } from './ai.js'
import { adminRoutes, userSettingsRoutes } from './admin.js'
import { statsRoutes } from './stats.js'
import { importRoutes } from './import.js'
import { exportRoutes } from './export.js'
import { configRoutes, notificationRulesAdminRoutes } from './notification-rules.js'
import { memoryRoutes } from './memory.js'
import { assetsRoutes } from './assets.js'
import { investmentRoutes } from './investments.js'
import { appUpdatePublicRoutes, appUpdateAdminRoutes } from './app-update.js'

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async () => {
    return { status: 'ok' }
  })

  // 无需认证的路由
  await authRoutes(app)

  // 需要认证的路由 — 用 register 隔离 hook 作用域
  await app.register(categoryRoutes)
  await app.register(accountRoutes)
  await app.register(transactionRoutes)
  await app.register(aiRoutes)
  await app.register(adminRoutes)
  await app.register(userSettingsRoutes)
  await app.register(statsRoutes)
  await app.register(importRoutes)
  await app.register(exportRoutes)
  await app.register(memoryRoutes)
  await app.register(assetsRoutes)
  await app.register(investmentRoutes)

  // 无认证的配置接口
  await configRoutes(app)

  // App 更新：公开接口（无认证）
  await appUpdatePublicRoutes(app)

  // 规则管理接口（admin）
  await app.register(notificationRulesAdminRoutes)

  // App 更新：管理接口（admin）
  await app.register(appUpdateAdminRoutes)
}
