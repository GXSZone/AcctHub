import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import {
  type CartGroup,
  externalProviders,
  groupedProvider,
  paymentRestriction,
} from '../contracts/payment-policy.ts';
import { Conflict } from './conflict.ts';
import { checkLimit, deliveryWindow } from './fulfillment.ts';
import type { Actor } from './index.ts';

type Line = CartGroup['items'][number] & {
  bucket: string;
  payee: { id: string; providers: string[]; standby?: boolean } | null;
  form: boolean;
  supply: boolean;
  review: boolean;
  room: number | null;
  held: boolean;
};

function separate(item: Line): CartGroup['reason'] {
  if (item.form) return 'form';
  if (item.payee?.standby) return 'standby';
  if (item.supply) return 'supply';
  if (item.review) return 'review';
  if (!item.instant) return 'manual';
  if (item.payee && !item.payee.providers.some(groupedProvider)) return 'channel';
  return null;
}

const productRules = sql`coalesce((select jsonb_array_length(f.fields)>0 from purchase_forms f where f.tenant=o.tenant and f.sku=o.sku order by f.revision desc limit 1),false) as form,
      exists(select 1 from consignment_offers c where c.tenant=o.tenant and c.sku=o.sku)
        or exists(select 1 from supply_agreements a where a.retailer=o.tenant and a.sku=o.sku) as supply`;

// 已预留的最后一件可能使可售库存归零。只核对本组锁定行，不能再次扣库存或重算库存资格。
export async function checkReservedCart(tx: Db, { tenant, buyer }: Actor, head: string, expected?: number) {
  const rows = await tx.execute<
    Line & { paused: boolean; stale: boolean; merchant: string | null; live: boolean }
  >(sql`
 select h.sku,h.price::text,o.instant,t.paused,h.collection_merchant as merchant,
  h.state='pending' and h.expires_at>clock_timestamp() as live,
  (not o.published or o.restricted or h.kind<>o.kind or h.cost<>o.cost or h.list_price<>o.price
   or h.price<>retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps)) as stale,
  case when h.collector is not null then jsonb_build_object('id',h.collector,'providers',h.collection_providers,'standby',h.withheld) end as payee,
  ${productRules}
 from checkouts h join offers o using(tenant,sku) join tenants t using(tenant)
 where h.tenant=${tenant} and h.buyer=${buyer} and h.cart_head=${head}
 order by h.sku for update of h,o`);
  if (rows.length < 2 || rows.length > 10 || (expected !== undefined && rows.length !== expected))
    throw new Conflict('REQUEST_CHANGED');
  const limit = await checkLimit(tx, tenant, 'claim', rows.length);
  const threshold = BigInt(limit.threshold);
  for (const item of rows) {
    if (item.paused) throw new Conflict('PAUSED');
    if (!item.live) throw new Conflict('ORDER_FINAL');
    if (item.stale) throw new Conflict('PRICE_CHANGED');
    if (
      item.merchant !== rows[0].merchant ||
      item.payee?.id !== rows[0].payee?.id ||
      item.payee?.providers.join('/') !== rows[0].payee?.providers.join('/')
    )
      throw new Conflict('REQUEST_CHANGED');
    const reason = separate({ ...item, review: threshold > 0n && threshold <= BigInt(item.price) });
    if (reason) throw new Conflict(reason === 'review' ? 'FULFILLMENT_LIMIT' : 'INVALID');
  }
  return limit.version;
}

// 只读预检，所有金额、履约规则、收款方和商户分组均来自同一条查询。
// 选品变动只需重新预检，真正支付仍会逐行锁定并校验原价和收款方。
export async function planCart(db: Db, { tenant, buyer }: Actor, skus: string[]) {
  const rows = await db.execute<Line>(sql`
    select o.sku,g.bucket,o.instant,p.price::text as price,collection_target(o.tenant,o.sku,p.price) as payee,
      ${productRules}, l.room,l.held,(l.threshold>0 and l.threshold<=p.price) as review
    from offers o join cart_merchant_groups(${tenant},array[${sql.join(
      skus.map((sku) => sql`${sku}::uuid`),
      sql`,`
    )}]) g on g.sku=o.sku
    cross join lateral (select retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps) as price) p
    cross join (${deliveryWindow(tenant)}) l
    join tenants t on t.tenant=o.tenant
    where o.tenant=${tenant} and not t.paused and saleable_stock(o.tenant,o.sku)>0
    order by o.sku`);
  const bins = new Map<string, Line[]>();
  for (const row of rows) {
    if (BigInt(row.price) < 1n || BigInt(row.price) > 99999999n) continue;
    const reason = separate(row);
    const key =
      reason && (row.payee || !['manual', 'review'].includes(reason))
        ? row.sku
        : [row.payee ? row.bucket : 'self', reason].join('/');
    const bin = bins.get(key) ?? [];
    bin.push(row);
    bins.set(key, bin);
  }
  const groups: CartGroup[] = [];
  for (const bin of bins.values()) {
    for (let first = 0; first < bin.length; ) {
      let total = 0n;
      const items: CartGroup['items'] = [];
      const line = bin[first];
      // 11 件分成 9+2，避免在十件上限处人为制造单笔。
      const size = bin.length - first === 11 ? 9 : 10;
      while (first < bin.length && items.length < size) {
        const { sku, price, instant } = bin[first];
        if (total + BigInt(price) > 99999999n) break;
        total += BigInt(price);
        items.push({ sku, price, instant });
        first++;
      }
      const reason =
        separate(line) ?? (line.held || (line.room !== null && line.room < items.length) ? 'limits' : null);
      groups.push({
        items,
        collector: line.payee?.id ?? null,
        reason: reason ?? (bin.length > items.length ? 'limits' : bins.size > 1 ? 'separate' : null),
        channels:
          reason || items.length < 2
            ? []
            : externalProviders.map((provider) => ({
                provider,
                reason: paymentRestriction(provider, total, { cart: true, collector: line.payee?.providers }),
              })),
      });
    }
  }
  return groups;
}
