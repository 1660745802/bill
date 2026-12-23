import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config();

export interface AppConfig {
  port: number;
  jwtSecret: string;
  adminUsername: string;
  adminPassword: string;
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
  /** 允许在 ai_base_url 中访问的本地/私网主机白名单（逗号分隔，如 host.docker.internal,localhost） */
  aiAllowedHosts: string[];
  dbPath: string;
  corsOrigins: string[];
  updatesDir: string;
  /** 通知规则内容真源文件路径（进 git；启动时读取并发布） */
  rulesPath: string;
  /** 对外公开基础 URL（如 https://bill.example.com），用于拼装 APK 下载地址，防止 Host/Forwarded 头伪造 */
  publicBaseUrl: string;
  /** 是否信任反向代理的 X-Forwarded-* 头（用于限流真实 IP 与协议/主机识别）；生产部署在反代后按需开启 */
  trustProxy: boolean | string;
}

/**
 * 已知的**占位**密钥/口令（.env.example、docker-compose.yml 默认值、本文件兜底值）。
 * 启动时据此告警：这几串是公开的，等于没配。
 * 单独放在这里是因为 compose 的兜底值和 config 的兜底值**不是同一个串**，
 * 只比对自己那一串，会让「走 docker-compose 部署但忘了改密钥」这类最常见的
 * 误配一声不响地放过去。新增默认值时同步加进来。
 */
export const PLACEHOLDER_JWT_SECRETS: readonly string[] = [
  'your-random-secret-at-least-32-chars',
  'please-change-this-secret-in-production',
];
export const PLACEHOLDER_ADMIN_PASSWORDS: readonly string[] = ['changeme123'];

/** 必须在数据库、目录和 seed 等启动副作用之前调用；不打印密钥值。 */
export function validateStartupConfig(
  appConfig: Pick<AppConfig, 'jwtSecret'> = config,
  nodeEnv = process.env.NODE_ENV,
): void {
  const secret = appConfig.jwtSecret.trim();
  const isPlaceholder = PLACEHOLDER_JWT_SECRETS.includes(secret);
  if (nodeEnv === 'production' && (secret.length < 32 || isPlaceholder)) {
    throw new Error('[Config] 生产环境 JWT_SECRET 必须显式配置为非占位且至少32个字符的密钥');
  }
  // 开发/测试仍可使用占位值，但不能静默放过公开的默认密钥。
  if (isPlaceholder) {
    console.warn('[Security] JWT_SECRET 使用默认/占位值，生产环境请务必设置自定义密钥！');
  }
}

// PORT 兜底：非整数 / 越界一律回落 3000，否则 NaN 会一路传到 app.listen。
const rawPort = (process.env.PORT ?? '').trim();
const parsedPort = Number.parseInt(rawPort, 10);
const port =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000;
if (rawPort !== '' && rawPort !== String(port)) {
  console.warn(`[Config] PORT=${rawPort} 非法，已回退到 ${port}`);
}

function parseTrustProxy(raw: string | undefined): boolean | string {
  const v = (raw ?? '').trim();
  if (!v || v === 'false' || v === '0') return false;
  if (v === 'true' || v === '1') return true;
  return v;
}

const rawAiBaseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const rawAllowedHosts = (process.env.AI_ALLOWED_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// 若运维通过环境变量显式配置了本机/内网 AI_BASE_URL，自动将其主机名纳入白名单，
// 避免自部署本机网关被误拦，同时阻止通过管理接口任意 SSRF 到其他内网目标。
try {
  const envHost = new URL(rawAiBaseUrl).hostname.toLowerCase();
  if (envHost && !rawAllowedHosts.includes(envHost)) {
    rawAllowedHosts.push(envHost);
  }
} catch {
  // 留给 validateAiBaseUrl 报错
}

function isMetadataIp(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === '169.254.169.254' ||
    h === '::ffff:169.254.169.254' ||
    h === 'metadata.google.internal' ||
    h.startsWith('169.254.') ||
    h.startsWith('fe80:')
  );
}

function isPrivateOrLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === 'host.docker.internal') {
    return true;
  }
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  // IPv6 ULA (fc00::/7) / IPv4-mapped loopback or private
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(h) || h.startsWith('::ffff:127.') || h.startsWith('::ffff:10.') || h.startsWith('::ffff:192.168.')) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

/**
 * 校验并规范化 AI Base URL（防 SSRF / 非法协议 / 尾斜杠导致双斜杠路径）。
 * 始终阻止云元数据/链路本地地址（169.254.* / fe80:*）；
 * 回环与私网地址仅当主机名在 `allowedHosts`（含环境变量 `AI_ALLOWED_HOSTS` 与 `AI_BASE_URL` 主机）内才放行。
 */
export function validateAiBaseUrl(
  raw: string,
  allowedHosts: readonly string[] = config.aiAllowedHosts,
): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, message: 'ai_base_url 不能为空' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'ai_base_url 不是合法的 URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: 'ai_base_url 仅支持 http 或 https 协议' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: 'ai_base_url 不得包含内嵌认证信息' };
  }
  const host = parsed.hostname.toLowerCase();
  if (isMetadataIp(host)) {
    return { ok: false, message: 'ai_base_url 禁止指向云元数据或链路本地地址' };
  }
  if (isPrivateOrLoopbackHost(host) && !allowedHosts.includes(host)) {
    return {
      ok: false,
      message: `ai_base_url 指向本地/内网地址 (${host})，如需访问本机网关请先在环境变量 AI_ALLOWED_HOSTS 中显式放行`,
    };
  }
  return { ok: true, url: trimmed };
}

export const config: AppConfig = {
  port,
  jwtSecret: process.env.JWT_SECRET || 'your-random-secret-at-least-32-chars',
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'changeme123',
  aiBaseUrl: rawAiBaseUrl,
  aiApiKey: process.env.AI_API_KEY || 'sk-your-key',
  aiModel: process.env.AI_MODEL || 'gpt-4o-mini',
  aiAllowedHosts: rawAllowedHosts,
  dbPath: process.env.DB_PATH || './data/bill.db',
  corsOrigins: (process.env.CORS_ORIGINS ?? (process.env.NODE_ENV === 'production' ? '' : '*'))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  updatesDir: process.env.UPDATES_DIR || path.join(process.cwd(), 'data', 'updates'),
  rulesPath: process.env.RULES_PATH || path.join(process.cwd(), 'config', 'rules.json'),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
};
