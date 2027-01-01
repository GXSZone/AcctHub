import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { list as alipay } from '../../packages/alipay/index.ts';
import { channelCode, checkoutChannels } from '../../packages/contracts/payment-policy.ts';
import { list as epay } from '../../packages/epay/index.ts';
import { history as stripe } from '../../packages/payments/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { personalHistory as usdt } from '../../packages/usdt/index.ts';

// 账户只查看本人的充值。各渠道独立读取，不对外请求，也不把管理员的待核单记录带入个人账单。
export async function rechargeOverview(db: PostgresJsDatabase, actor: Actor, channels: string[]) {
  const owner = { tenant: actor.tenant, buyer: actor.buyer };
  const active = channels.map((id) => checkoutChannels[channelCode.parse(id)]);
  const networks = active.flatMap((c) => (c.provider === 'usdt' ? [{ network: c.method }] : []));
  const enabled = (name: string) => active.some((c) => c.provider === name);
  let firstError: unknown;
  const failed = (error: unknown) => {
    firstError ??= error;
    return null;
  };
  const fiat = async (provider: string, read: typeof stripe) => {
    const items = await read(db, owner, 'wallet').catch(failed);
    return items && { enabled: enabled(provider), items };
  };
  const Stripe = await fiat('stripe', stripe);
  const Alipay = await fiat('alipay', alipay);
  const Epay = await fiat('epay', epay);
  const items = await usdt(db, owner).catch(failed);
  if (!Stripe && !Alipay && !Epay && !items) throw firstError ?? new Error('UNAVAILABLE');
  return { Stripe, Alipay, Epay, USDT: items && { networks, items } };
}
