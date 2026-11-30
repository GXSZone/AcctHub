import { type Env, getRequiredJwtSecret } from '../../env';
import { SESSION_TTL_SECONDS, signToken, verifyToken } from '../../infra/auth-crypto';
import { sha256Hex } from '../../infra/crypto';
import { type AppDatabase, createDb } from '../../infra/db';
import { deleteUserSessionByHashRepo, findActiveUserSessionRepo, rotateUserSessionRepo } from './auth.repo';

const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;

function getBearerToken(req: Request): string | null {
  const header = req.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token && token.length <= 2048 ? token : null;
}

export async function issueAuthSession(
  db: AppDatabase,
  env: Env,
  account: { id: number; role: string; siteAgentId: number; sessionVersion: number },
  loginSiteAgentId = account.siteAgentId
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + (account.role === 'admin' ? ADMIN_SESSION_TTL_SECONDS : SESSION_TTL_SECONDS);
  const token = await signToken(
    {
      sub: account.id,
      role: account.role,
      site_agent_id: account.siteAgentId,
      login_site_agent_id: loginSiteAgentId,
      jti: crypto.randomUUID(),
    },
    getRequiredJwtSecret(env),
    expiresAt
  );
  const tokenHash = await sha256Hex(token);

  await rotateUserSessionRepo(db, {
    userId: account.id,
    tokenHash,
    sessionVersion: account.sessionVersion,
    expiresAt,
    now,
  });
  return token;
}

export async function readAuthSession(req: Request, env: Env) {
  const token = getBearerToken(req);
  if (!token) return null;
  const payload = await verifyToken(token, getRequiredJwtSecret(env));
  if (!payload || typeof payload.sub !== 'number' || typeof payload.jti !== 'string') return null;

  const user = await findActiveUserSessionRepo(
    createDb(env.DB),
    await sha256Hex(token),
    payload.sub,
    Math.floor(Date.now() / 1000)
  );
  if (!user) return null;
  // 后台权限必须来自管理员重新登录签发的会话，会员令牌不可随账号提权。
  if (user.role === 'admin' && payload.role !== 'admin') return null;
  return user;
}

export async function revokeAuthSession(req: Request, env: Env) {
  const token = getBearerToken(req);
  if (token) {
    await deleteUserSessionByHashRepo(createDb(env.DB), await sha256Hex(token));
  }
  return { ok: true };
}
