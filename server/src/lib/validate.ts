/**
 * 请求体校验失败的人话 —— 全仓唯一实现。
 *
 * 为什么要有这层：zod 的默认文案是英文、且只说类型（`Required`、`Expected number,
 * received string`），而各路由过去都只取 `err.errors[0].message` →
 * 用户看到的就是这三句英文，既不知道**哪个字段**错了，也不知道**该怎么改**。
 * 契约（docs/server/API.md §2）要求 400 的 `message` 是可直接展示的中文，
 * 所以这里把「字段路径 + 中文原因」拼成一句，并给前端留一份结构化的 `fields`。
 *
 * 判据只用 issue 的机械字段（code/path/expected/minimum…），不看文案——
 * 中文原因由本文件给，路由里 schema 上的自定义 message 优先（作者已经写成中文）。
 */

import { z } from 'zod'

/** 常见字段名 → 中文标签。没登记的字段用原始路径，不要编造含义。 */
const FIELD_LABELS: Record<string, string> = {
  amount: '金额',
  date: '日期',
  time: '时间',
  type: '类型',
  name: '名称',
  username: '用户名',
  password: '密码',
  email: '邮箱',
  invite_code: '邀请码',
  category_id: '分类',
  account_id: '账户',
  target_account_id: '转入账户',
  description: '备注',
  tags: '标签',
  status: '状态',
  page: '页码',
  limit: '每页条数',
  input: '记账内容',
  message: '消息',
  session_id: '会话',
  budget: '预算',
  month: '月份',
  year: '年份',
  start_date: '开始日期',
  end_date: '结束日期',
  items: '条目',
  code: '验证码',
  url: '地址',
  base_url: '接口地址',
  model: '模型',
  temperature: '温度',
  question: '问题',
  answer: '答案',
  symbol: '代码',
  shares: '份额',
  price: '价格',
  rule: '规则',
  rules: '规则',
  value: '值',
  key: '键',
}

/** 是否已经是中文文案（schema 里作者手写的 message 一律原样用） */
function isChinese(text: string): boolean {
  return /[\u4e00-\u9fa5]/.test(text)
}

function labelOf(path: (string | number)[]): string {
  if (path.length === 0) return ''
  const joined = path.join('.')
  const head = String(path[path.length - 1])
  const label = FIELD_LABELS[head]
  if (!label) return joined
  // 数组下标保留位置，读起来是「条目[0].金额」
  return joined.replace(/\.(\d+)(?=\.|$)/g, '[$1]').replace(head, label)
}

/** 单个 issue → 中文原因（不带字段名） */
function reasonOf(issue: z.ZodIssue): string {
  if (issue.code === 'custom' && isChinese(issue.message)) return issue.message

  switch (issue.code) {
    case 'invalid_type':
      if (issue.received === 'undefined' || issue.received === 'null') return '必填'
      switch (issue.expected) {
        case 'number':
          return '必须是数字'
        case 'string':
          return '必须是文本'
        case 'boolean':
          return '必须是布尔值'
        case 'array':
          return '必须是数组'
        case 'object':
          return '必须是对象'
        default:
          return `必须是 ${issue.expected}`
      }
    case 'too_small':
      return issue.type === 'array' || issue.type === 'string'
        ? `至少 ${issue.minimum} 个字符/项`
        : `不能小于 ${issue.minimum}`
    case 'too_big':
      return issue.type === 'array' || issue.type === 'string'
        ? `最多 ${issue.maximum} 个字符/项`
        : `不能大于 ${issue.maximum}`
    case 'invalid_enum_value':
      return `只能是 ${issue.options.join(' / ')} 之一`
    case 'invalid_string':
      switch (issue.validation) {
        case 'email':
          return '邮箱格式不正确'
        case 'url':
          return '地址格式不正确'
        case 'uuid':
          return '格式不正确'
        case 'regex':
          return '格式不正确'
        case 'datetime':
          return '时间格式不正确'
        default:
          return '格式不正确'
      }
    case 'invalid_date':
      return '日期格式不正确'
    case 'not_finite':
      return '必须是有效数字'
    case 'invalid_literal':
      return `值必须是 ${String(issue.expected)}`
    case 'unrecognized_keys':
      return '' // 多余字段不打扰用户
    default:
      return isChinese(issue.message) ? issue.message : '格式不正确'
  }
}

/** 结构化的字段级错误（响应里的 `fields`，前端可定位到输入框） */
export interface FieldError {
  path: string
  message: string
}

/**
 * zod 错误 → 全部字段错误（最多 5 条，够前端定位又不至于刷屏）。
 * 空路径（整包 body 校验失败）的项目不出现在 fields 里，但仍会进 message。
 */
export function zodFields(err: z.ZodError): FieldError[] {
  return err.issues
    .map((issue) => {
      const reason = reasonOf(issue)
      if (!reason) return null
      return { path: issue.path.join('.'), message: reason }
    })
    .filter((x): x is FieldError => x !== null && x.path !== '')
    .slice(0, 5)
}

/**
 * zod 错误 → 一句可直接展示给用户的中文。
 *
 * 例：`金额：不能小于 1`、`日期：必填`、`备注：最多 200 个字符/项`。
 * 多个字段同时错时只报第一个（用户改完再校验下一轮，避免一次糊一脸），
 * 其余仍通过 `fields` 下发。
 */
export function zodMessage(err: z.ZodError): string {
  const issues = err.issues.filter((i) => reasonOf(i) !== '')
  if (issues.length === 0) return '请求参数不正确'
  const first = issues[0]!
  const reason = reasonOf(first)
  // schema 作者自己写的中文文案已是完整一句（如「密码的 UTF-8 编码不能超过72字节」），再加字段前缀反而重复
  if (first.code === 'custom' && isChinese(first.message)) return reason
  const label = labelOf(first.path)
  return label ? `${label}：${reason}` : reason
}

/**
 * 一次拿到 400 响应需要的三样：message + fields。
 * 路由里的写法固定为：
 * ```ts
 * if (err instanceof z.ZodError) {
 *   reply.code(400)
 *   return { code: 2000, data: null, ...zodResponse(err) }
 * }
 * ```
 */
export function zodResponse(err: z.ZodError): { message: string; fields: FieldError[] } {
  return { message: zodMessage(err), fields: zodFields(err) }
}
