import { type Env, isDevOrTestEnv } from '../../env';
import { isDomainExpiryPassed, normalizeHostname } from '../../infra/cloudflare-saas';
import type { AppDatabase } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { findActiveAgentById } from '../auth/auth.repo';
import { findTenantDomainByHost } from '../tenant/tenant.repo';
import { loadTenantBootstrapSettingsRepo } from '../tenant/tenant-settings.repo';

/**
 * 校验 OAuth 回调或回跳 Origin 是否严格归属指定站点租户且当前处于活跃有效态：
 * - 配置保存（PUT /config）与运行时（POST /start、GET /:provider/callback）共用同一归属真相源；
 * - 若分站独立域名在配置后被吊销、到期或解绑过户给其他分站，运行时立即硬拦截，阻断授权码与一次性票据跨站逃逸。
 */
export async function assertValidOAuthCallbackBaseUrl(
  env: Env,
  db: AppDatabase,
  ownerAgentId: number,
  rawBaseInput?: string
): Promise<void> {
  const rawBase = (rawBaseInput || '').trim().replace(/\/+$/, '');
  if (!rawBase) return;

  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw Errors.validation('OAuth 回调基础域名格式无效，请填写如 https://example.com 的站点地址');
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password ||
    parsed.origin !== rawBase
  ) {
    throw Errors.validation('OAuth 回调基础域名仅支持纯 http(s):// Origin（不含路径、查询参数或凭据）');
  }

  const host = normalizeHostname(parsed.hostname);
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (!isDevOrTestEnv(env)) {
    if (isLoopback) {
      throw Errors.forbidden('生产环境禁止使用本地回环地址作为 OAuth 回调或回跳域名');
    }
    if (parsed.protocol !== 'https:') {
      throw Errors.validation('生产环境 OAuth 回调基础域名必须使用 https:// 协议');
    }
  }

  const { saasCfg, policy } = await loadTenantBootstrapSettingsRepo(env, db, env.MAIN_HOSTNAMES);
  if (saasCfg.cnameTarget && (host === saasCfg.cnameTarget || host.endsWith(`.${saasCfg.cnameTarget}`))) {
    throw Errors.forbidden('不能将平台 CNAME 接入域配置为 OAuth 回调地址');
  }

  if (ownerAgentId > 0) {
    const agent = await findActiveAgentById(db, ownerAgentId);
    if (!agent) throw Errors.forbidden('当前代理分站未激活，无法使用 OAuth 回调域名');
    const domainHit = await findTenantDomainByHost(db, host);
    const ownsActiveCustomDomain =
      Boolean(domainHit) &&
      domainHit?.agent?.id === ownerAgentId &&
      domainHit.status === 'active' &&
      !isDomainExpiryPassed(domainHit.expiresAt);
    const matchesNeutralSubdomain =
      Boolean(saasCfg.neutralBaseDomain) &&
      host === `${agent.slug.toLowerCase()}.${saasCfg.neutralBaseDomain}`;
    const matchesLocalSubdomain = isDevOrTestEnv(env) && host === `${agent.slug.toLowerCase()}.localhost`;
    if (!ownsActiveCustomDomain && !matchesNeutralSubdomain && !matchesLocalSubdomain) {
      throw Errors.forbidden('OAuth 回调基础域名必须是当前分站已授权激活的自有独立域名或专属二级域');
    }
    return;
  }

  // 主站配置：严禁指向分站独立域名或分站二级域；若配置了主站白名单则必须命中白名单
  const domainHit = await findTenantDomainByHost(db, host);
  if (
    domainHit ||
    (saasCfg.neutralBaseDomain &&
      (host === saasCfg.neutralBaseDomain || host.endsWith(`.${saasCfg.neutralBaseDomain}`))) ||
    host.endsWith('.localhost')
  ) {
    throw Errors.forbidden('主站 OAuth 回调基础域名不能指向分站域名或中性泛子域基座');
  }
  if (
    policy.mainHostnames.length > 0 &&
    !policy.mainHostnames.includes(host) &&
    !(isDevOrTestEnv(env) && isLoopback)
  ) {
    throw Errors.forbidden('主站 OAuth 回调基础域名必须命中平台主站白名单');
  }
}

/** 运行时复核已配置的 callbackBaseUrl 或回跳 returnOrigin 仍归属当前租户（防域名吊销/到期/过户后继续使用） */
export async function assertRuntimeOAuthOriginOwned(
  env: Env,
  db: AppDatabase,
  ownerAgentId: number,
  rawOrigin: string
): Promise<void> {
  if (!rawOrigin?.trim()) {
    throw Errors.forbidden('当前站点关联的 OAuth 回调或回跳域名已失效、过期或不再归属本站，请重新配置后登录');
  }
  try {
    await assertValidOAuthCallbackBaseUrl(env, db, ownerAgentId, rawOrigin);
  } catch {
    throw Errors.forbidden('当前站点关联的 OAuth 回调或回跳域名已失效、过期或不再归属本站，请重新配置后登录');
  }
}

/** 清洗第三方 OAuth 取消或错误回传文本，防止超长伪造文案与控制字符注入 */
export function sanitizeOAuthCallbackError(errorCode?: string, errorDescription?: string): string {
  const code = (errorCode || '').trim().toLowerCase();
  if (code === 'access_denied' || code === 'user_cancelled_login') {
    return '已取消第三方登录授权';
  }
  const raw = (errorDescription || errorCode || '授权已取消')
    .replace(/[\p{Cc}<>]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (raw || '授权已取消').slice(0, 120);
}
