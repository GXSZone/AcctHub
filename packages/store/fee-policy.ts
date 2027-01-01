import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { channelCode, checkoutChannels, externalProviders } from '../contracts/payment-policy.ts';
import { Conflict } from './conflict.ts';

const amount = z.int().min(0).max(99999999);
const contract = z
  .strictObject({
    provider: z.enum(externalProviders),
    tenant: z.union([z.uuid().toLowerCase(), z.literal('*')]),
    merchant: z.string().regex(/^(?:[A-Za-z0-9_-]{1,80}|\*)$/),
    version: z.int().positive().max(2147483647),
    bps: z.int().min(0).max(10000),
    fixed: amount.default(0),
    minimum: amount.default(0),
    cap: amount.optional(),
  })
  .refine((r) => r.cap === undefined || (r.cap >= r.minimum && r.cap >= r.fixed && r.cap > 0));
type Contract = z.infer<typeof contract>;
const registry = z.array(contract);
let last: string | undefined;
let policies: Contract[] = [];

// 通配也必须显式声明。重复命中或合同不完整时停止收款，不假定免费。
export function feePolicy(raw: string | undefined, tenant: string, provider: string, merchant: string) {
  if (raw !== last) {
    last = raw;
    try {
      policies = registry.parse(JSON.parse(raw || '[]'));
    } catch {
      policies = [];
    }
  }
  const matches = policies.filter(
    (r) =>
      r.provider === provider &&
      (r.tenant === '*' || r.tenant === tenant) &&
      (r.merchant === '*' || r.merchant === merchant)
  );
  return matches.length === 1 ? { ...matches[0], tenant, merchant } : null;
}

export function estimatedFee(cents: bigint, rule: Contract) {
  const fee = BigInt(rule.fixed) + (cents * BigInt(rule.bps) + 9999n) / 10000n;
  if (fee < BigInt(rule.minimum)) return BigInt(rule.minimum);
  if (rule.cap !== undefined && fee > BigInt(rule.cap)) return BigInt(rule.cap);
  return fee;
}

// 目录与实际付款共用商户、合同版本及超支判断。一次查询核对全部候选，不向前台披露商户和费率。
async function activeQuotes(db: Db, tenant: string, quotes: { name: string; rule: Contract }[]) {
  if (!quotes.length) return [];
  const choices = sql.join(
    quotes.map(
      ({ rule }, index) =>
        sql`(${index}::integer,${rule.provider}::text,${rule.merchant}::text,${rule.version}::integer)`
    ),
    sql`,`
  );
  const available = await db.execute<{ position: number }>(sql`
    select q.position from (values ${choices}) as q(position,provider,merchant,version)
    where not exists(select 1 from fee_overruns f where f.tenant=${tenant}
      and f.provider=q.provider and f.merchant=q.merchant and f.version>=q.version)
    order by q.position`);
  return available.map((r) => quotes[r.position]);
}
export async function pricedMethods(
  db: Db,
  tenant: string,
  names: string[],
  resolve: (tenant: string, provider: string, method?: string) => string | undefined
) {
  const quoted = names.flatMap((name) => {
    const { provider, method } = checkoutChannels[channelCode.parse(name)];
    const merchant = resolve(tenant, provider, method || undefined);
    if (!merchant || merchant === '*') return [];
    const rule = feePolicy(process.env.STORE_PAYMENT_FEES, tenant, provider, merchant);
    return rule ? [{ name, rule }] : [];
  });
  return (await activeQuotes(db, tenant, quoted)).map((q) => q.name);
}

export async function feeBudget(tx: Db, tenant: string, provider: string, merchant: string, cents: bigint) {
  const rule = feePolicy(process.env.STORE_PAYMENT_FEES, tenant, provider, merchant);
  if (!rule) throw new Conflict('FEE_UNAVAILABLE');
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`fees:${tenant}:${provider}`},0))`
  );
  const [allowed] = await activeQuotes(tx, tenant, [{ name: provider, rule }]);
  if (!allowed) throw new Conflict('FEE_UNAVAILABLE');
  const estimate = estimatedFee(cents, rule);
  if (estimate > cents) throw new Conflict('PRICE_CHANGED');
  return { rule, estimate };
}
