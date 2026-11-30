import type { Env } from '../../env';
import { decryptSecret, encryptSecret } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { AppError, Errors } from '../../infra/errors';
import { buildTotpOtpAuthUri, generateTotpSecretBase32, verifyTotpCodeWithStep } from '../../infra/totp';
import {
  claimTotpStepIfFreshRepo,
  disableAdminTotpRepo,
  enableAdminTotpRepo,
  findAdminTotpStateByUserIdRepo,
} from './auth.repo';

/** 查询当前管理员 2FA 开启状态 */
export async function getAdmin2FaStatus(env: Env, userId: number) {
  const row = await findAdminTotpStateByUserIdRepo(createDb(env.DB), userId);
  if (!row) throw Errors.notFound('管理员账号不存在');
  return { enabled: Number(row.totpEnabled || 0) === 1, email: row.email };
}

/** 生成新的 TOTP 密钥与 otpauth:// 绑定链接（已启用时禁止无验证覆盖密钥） */
export async function setupAdmin2Fa(env: Env, userId: number) {
  const row = await findAdminTotpStateByUserIdRepo(createDb(env.DB), userId);
  if (!row) throw Errors.notFound('管理员账号不存在');
  if (Number(row.totpEnabled || 0) === 1) {
    throw Errors.conflict('已开启两步验证，请先验证并关闭当前 2FA 后再重新绑定');
  }
  const secret = generateTotpSecretBase32();
  const otpauthUrl = buildTotpOtpAuthUri({
    issuer: 'AcctHub Admin',
    accountEmail: row.email,
    secretBase32: secret,
  });
  return {
    secret,
    otpauth_url: otpauthUrl,
    already_enabled: false,
  };
}

/** 验证 6 位动态验证码无误后正式加密保存密钥并开启管理员 2FA（已启用时禁止覆写） */
export async function enableAdmin2Fa(env: Env, userId: number, input: { secret: string; code: string }) {
  const db = createDb(env.DB);
  const row = await findAdminTotpStateByUserIdRepo(db, userId);
  if (!row) throw Errors.notFound('管理员账号不存在');
  if (Number(row.totpEnabled || 0) === 1) {
    throw Errors.conflict('已开启两步验证，请先验证并关闭当前 2FA 后再重新绑定');
  }
  const check = await verifyTotpCodeWithStep(input.secret, input.code);
  if (!check.valid) {
    throw Errors.validation('动态验证码不正确，请核对验证器时间与 6 位数字后重试');
  }
  const enc = await encryptSecret(env, input.secret.trim().toUpperCase(), `admin-totp:${userId}`);
  const enabled = await enableAdminTotpRepo(db, userId, enc);
  if (!enabled) {
    throw Errors.conflict('已开启两步验证，请勿重复覆盖');
  }
  return { ok: true, enabled: true };
}

/** 验证当前 6 位动态码后关闭管理员 2FA */
export async function disableAdmin2Fa(env: Env, userId: number, input: { code: string }) {
  const db = createDb(env.DB);
  const row = await findAdminTotpStateByUserIdRepo(db, userId);
  if (!row || Number(row.totpEnabled || 0) !== 1 || !row.totpSecretEnc) {
    throw Errors.validation('当前管理员账号尚未开启 2FA 两步验证');
  }
  const secret = await decryptSecret(env, row.totpSecretEnc, `admin-totp:${userId}`);
  const check = await verifyTotpCodeWithStep(secret, input.code);
  if (!check.valid) {
    throw Errors.validation('当前动态验证码不正确，无法关闭 2FA');
  }
  await disableAdminTotpRepo(db, userId);
  return { ok: true, enabled: false };
}

/** 登录时校验管理员 2FA（若已开启但未传码抛 TOTP_REQUIRED，传码错误或重放抛 401） */
export async function assertAdminLogin2FaIfEnabled(
  env: Env,
  userRow: { id: number; role: string; totpEnabled: number; totpSecretEnc: string },
  totpCode?: string
): Promise<void> {
  if (userRow.role !== 'admin' || Number(userRow.totpEnabled || 0) !== 1 || !userRow.totpSecretEnc) {
    return;
  }
  const clean = (totpCode || '').trim();
  if (!clean) {
    throw new AppError('TOTP_REQUIRED', '该管理员账号已开启两步验证，请输入 6 位动态验证码', {
      status: 401,
      details: { requires_2fa: true },
    });
  }
  const secret = await decryptSecret(env, userRow.totpSecretEnc, `admin-totp:${userRow.id}`);
  const check = await verifyTotpCodeWithStep(secret, clean);
  if (!check.valid || check.step === null) {
    throw Errors.unauthorized('两步动态验证码不正确，请重新输入');
  }
  const fresh = await claimTotpStepIfFreshRepo(createDb(env.DB), userRow.id, check.step);
  if (!fresh) {
    throw Errors.unauthorized('该两步动态验证码已使用，请等待下一个 30 秒周期生成新验证码');
  }
}
