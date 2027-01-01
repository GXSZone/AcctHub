import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { z } from 'zod';
import { paymentRestriction, type tender } from '../contracts/payment-policy.ts';
import { holdRefund } from '../finance/refund-routing.ts';
import { checkoutHolds } from '../ledger/holds.ts';
import { post } from '../ledger/index.ts';
import { checkReservedCart } from './cart-plan.ts';
import { cancelCheckout, lockRequest } from './checkout.ts';
import { holdFunds } from './checkout-holds.ts';
import { deliverSupply } from './consignment.ts';
import { feeBudget } from './fee-policy.ts';
import { checkLimit } from './fulfillment.ts';
import { type Actor, buy, Conflict } from './index.ts';

type Provider = z.infer<typeof tender>['provider'];
// 收银渠道共用回执表。账户充值列表排除所有关联商品支付的回执，包括仍在处理中和已经关闭的尝试。
export function receiptScope({ tenant, buyer }: Actor, view: 'channel' | 'wallet') {
  const owner = sql`tenant=${tenant} and buyer=${buyer}`;
  return view === 'channel'
    ? owner
    : sql`${owner} and request_id not in (
   select request_id from checkout_payments where ${owner}
 )`;
}

export function preparePayment(
  db: Db,
  { tenant, buyer }: Actor,
  id: string,
  input: z.infer<typeof tender>,
  directMerchant: string | undefined
) {
  return db.transaction(async (tx) => {
    const [checkout] = await tx.execute<{
      cart: string | null;
      paused: boolean;
      merchant: string | null;
      instant: boolean;
      due: string;
      collector: string | null;
      providers: string[];
    }>(sql`select h.cart_head as cart,t.paused,h.instant,h.collector,h.collection_merchant as merchant,h.collection_providers as providers,
      case when h.cart_head is null then (h.price-h.promo_cents)::text else (select sum(i.price)::text from checkouts i
        where (i.tenant,i.buyer,i.cart_head)=(h.tenant,h.buyer,h.request_id)) end as due
      from checkouts h join tenants t using(tenant)
      where h.tenant=${tenant} and h.buyer=${buyer} and h.request_id=${id} and h.state='pending' and h.expires_at>clock_timestamp()
      for update of h for share of t`);
    if (!checkout) throw new Conflict('ORDER_FINAL');
    if (checkout.paused) throw new Conflict('PAUSED');
    const { provider, cents } = input;
    if (
      (checkout.cart && checkout.cart !== id) ||
      paymentRestriction(provider, BigInt(cents), {
        cart: !!checkout.cart,
        collector: checkout.collector ? checkout.providers : undefined,
        due: BigInt(checkout.due),
      })
    )
      throw new Conflict('INVALID');
    const version = checkout.cart
      ? await checkReservedCart(tx, { tenant, buyer }, id)
      : (await checkLimit(tx, tenant, checkout.instant ? 'claim' : 'reserve')).version;
    const method = input.method ?? '';
    const merchant = checkout.collector ? checkout.merchant : directMerchant;
    if (!merchant || merchant === '*') throw new Conflict('FEE_UNAVAILABLE');
    const [prior] = await tx.execute<{
      requestId: string;
      cents: string;
      merchant: string;
    }>(sql`select request_id as "requestId",cents::text,fee_policy->>'merchant' as merchant from checkout_payments
      where tenant=${tenant} and buyer=${buyer} and checkout_id=${id} and provider=${provider} and method=${method} and cents=${cents} and state='pending'`);

    const due = BigInt(checkout.due);
    if (prior) {
      if (prior.merchant !== merchant) throw new Conflict('PRICE_CHANGED');
      return { requestId: prior.requestId, cents: prior.cents };
    }
    if (BigInt(cents) !== due) {
      const held = (await checkoutHolds(tx, tenant, buyer, id)).find((r) => r.debit === `wallet:${buyer}`);
      if (!held) await holdFunds(tx, { tenant, buyer }, id, 'wallet', due - BigInt(cents));
      else if (BigInt(held.cents) !== due - BigInt(cents)) throw new Conflict('PRICE_CHANGED');
    }
    const { estimate, rule } = await feeBudget(tx, tenant, provider, merchant, BigInt(cents));
    const [budget] = checkout.cart
      ? await tx.execute(sql`select 1 from (
 select m.margin,h.price,sum(h.price) over(order by h.sku) as cumulative
 from checkouts h left join payment_margins m using(tenant,buyer,request_id)
 where h.tenant=${tenant} and h.buyer=${buyer} and h.cart_head=${id}
 ) a having bool_and(coalesce(margin>=fee_share(${String(estimate)},${cents},cumulative,price),false))`)
      : await tx.execute(
          sql`select 1 from payment_margins where tenant=${tenant} and buyer=${buyer} and request_id=${id} and margin>=${String(estimate)}`
        );
    if (!budget) throw new Conflict('PRICE_CHANGED');
    const [payment] = await tx.execute<{
      requestId: string;
      cents: string;
    }>(sql`insert into checkout_payments(tenant,buyer,checkout_id,provider,method,cents,estimated_fee,fee_policy,review_version)
      values(${tenant},${buyer},${id},${provider},${method},${cents},${String(estimate)},${JSON.stringify(rule)}::jsonb,${version}) returning request_id as "requestId",cents::text`);
    return payment;
  });
}

// 支付编号和首次出示收银台之间，店铺可能已暂停交付、改价或停用费率。
// 只在首次登记前复核。已派发的尝试使用原始凭据，网络调用始终留在事务外。
export function registerReceipt<T>(db: Db, actor: Actor, requestId: string, write: (tx: Db) => Promise<T>) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    const [payment] = await tx.execute<{
      checkout: string;
      cart: string | null;
      instant: boolean;
      paused: boolean;
      provider: Provider;
      cents: string;
      merchant: string;
      version: number;
      estimate: string;
    }>(sql`
     select p.checkout_id as checkout,h.cart_head as cart,h.instant,t.paused,p.provider,p.cents::text,
      p.fee_policy->>'merchant' as merchant,(p.fee_policy->>'version')::int as version,p.estimated_fee::text as estimate
     from checkouts h join checkout_payments p on (h.tenant,h.buyer,h.request_id)=(p.tenant,p.buyer,p.checkout_id)
     join tenants t on h.tenant=t.tenant
     where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${requestId}
       and p.state='pending' and p.issued_at is null
     for update of h,p for share of t`);
    if (payment) {
      if (payment.paused) throw new Conflict('PAUSED');
      if (payment.cart) await checkReservedCart(tx, actor, payment.checkout);
      else await checkLimit(tx, tenant, payment.instant ? 'claim' : 'reserve');
      const { rule, estimate } = await feeBudget(
        tx,
        tenant,
        payment.provider,
        payment.merchant,
        BigInt(payment.cents)
      );
      if (payment.version !== rule.version || payment.estimate !== String(estimate))
        throw new Conflict('PRICE_CHANGED');
    }
    return write(tx);
  });
}

// 收款和履约共用外层事务。已验证款项只记一次，履约拒绝时保留待处理的资金来源。
export async function receive(
  tx: Db,
  provider: Provider,
  row: { tenant: string; buyer: string; request_id: string; id: string; cents: string }
) {
  const { tenant, buyer, id, cents } = row;
  // 取消和渠道回执都按预留、尝试顺序取锁。关闭后收到的确证来款只恢复退款义务。
  const [ref] = await tx.execute<{ checkout_id: string }>(sql`select checkout_id from checkout_payments
   where tenant=${tenant} and buyer=${buyer} and request_id=${row.request_id}`);
  if (ref) {
    await lockRequest(tx, { tenant, buyer }, ref.checkout_id);
    await tx.execute(
      sql`select 1 from checkouts where tenant=${tenant} and buyer=${buyer} and request_id=${ref.checkout_id} for update`
    );
  }
  const [link] = ref
    ? await tx.execute<{
        checkout_id: string;
        cents: string;
        state: string;
        issued_at: string | null;
        provider: string;
        receipt_id: string | null;
      }>(sql`select checkout_id,cents::text,state,issued_at,provider,receipt_id from checkout_payments
    where tenant=${tenant} and buyer=${buyer} and request_id=${row.request_id} for update`)
    : [];
  if (link) {
    if (link.provider !== provider || link.cents !== cents) throw new Conflict('CONFLICT');
    if (link.state === 'applied' || link.state === 'unallocated') {
      if (link.receipt_id !== id) throw new Conflict('CONFLICT');
      return;
    }
    if (!link.issued_at && link.state === 'pending')
      await tx.execute(
        sql`update checkout_payments set issued_at=clock_timestamp() where tenant=${tenant} and request_id=${row.request_id}`
      );
  }
  const [held] =
    link && link.state === 'pending'
      ? await tx.execute<{
          cart: string | null;
          instant: boolean;
          sku: string;
          price: string;
          coupon: string | null;
          promo: string | null;
        }>(sql`select cart_head as cart,instant,sku,price::text,coupon,nullif(promo_cents,0)::text as promo from checkouts
      where tenant=${tenant} and buyer=${buyer} and request_id=${link.checkout_id} and state='pending' and expires_at>clock_timestamp() for update`)
      : [];
  if (held) await tx.execute(sql`select 1 from offers where tenant=${tenant} and sku=${held.sku} for update`);
  await post(
    tx,
    tenant,
    `${provider === 'stripe' ? 'topup' : provider}:${id}`,
    `${provider}_clearance`,
    `wallet:${buyer}`,
    BigInt(cents)
  );
  if (!link) return;
  let applied = false;
  if (held && cents === link.cents) {
    try {
      if (held.cart) {
        await tx.transaction(async (inner) => {
          const lines = await inner.execute<{ request_id: string; sku: string; price: string }>(
            sql`select request_id,sku,price::text from checkouts where tenant=${tenant} and buyer=${buyer} and cart_head=${link.checkout_id} order by sku for update`
          );
          if (lines.length < 2 || lines.reduce((n, i) => n + BigInt(i.price), 0n) !== BigInt(cents))
            throw new Conflict('PRICE_CHANGED');
          for (const line of lines) {
            const order = await buy(
              inner,
              { tenant, buyer },
              {
                confirmedTender: row.request_id,
                requestId: line.request_id,
                sku: line.sku,
                instant: true,
                expectedCents: line.price,
              }
            );
            if (order.state !== 'claimed') throw new Conflict('INVALID');
          }
        });
      } else
        await buy(
          tx,
          { tenant, buyer },
          {
            confirmedTender: row.request_id,
            requestId: link.checkout_id,
            sku: held.sku,
            instant: held.instant,
            expectedCents: held.price,
            coupon: held.coupon ?? undefined,
            promoCents: held.promo ?? undefined,
          }
        );
      applied = true;
    } catch (error) {
      const reason = error instanceof Error ? error.cause : null;
      if (
        !(error instanceof Conflict) &&
        !(
          reason instanceof Error &&
          'constraint_name' in reason &&
          ['ledger_wallet_nonnegative', 'trading_paused'].includes(String(reason.constraint_name))
        )
      )
        throw error;
    }
  }
  await tx.execute(sql`update checkout_payments set state=${applied ? 'applied' : 'unallocated'},receipt_id=${id},received_at=clock_timestamp()
    where request_id=${row.request_id} and tenant=${tenant} and buyer=${buyer}`);
  if (applied) {
    const [pending] = await tx.execute<{ id: string }>(
      sql`select p.id from purchases p join consignment_orders c on c.tenant=p.tenant and c.order_id=p.id where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${link.checkout_id}`
    );
    if (pending) {
      try {
        await deliverSupply(tx, pending.id, { tenant, buyer }, true);
      } catch (error) {
        const cause = error instanceof Error ? error.cause : null;
        if (
          !(error instanceof Conflict) &&
          !(
            cause instanceof Error &&
            'constraint_name' in cause &&
            ['ledger_wallet_nonnegative', 'trading_paused'].includes(String(cause.constraint_name))
          )
        )
          throw error;
      }
    }
  }
  if (!applied) {
    if (held) await cancelCheckout(tx, { tenant, buyer }, link.checkout_id);
    await holdRefund(tx, tenant, { payment: row.request_id });
  }
}

export async function paymentCollector(
  db: Db,
  { tenant, buyer }: Actor,
  id: string,
  provider: 'alipay' | 'epay'
) {
  const [route] = await db.execute<{ collector: string | null; merchant: string | null }>(
    sql`select h.collector,h.collection_merchant as merchant from checkout_payments p join checkouts h on h.tenant=p.tenant and h.buyer=p.buyer and h.request_id=p.checkout_id where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${id} and p.provider=${provider}`
  );
  return route;
}
