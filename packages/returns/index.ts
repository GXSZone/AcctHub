import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { originalFunds, settleOriginal } from '../finance/refund-routing.ts';
import { post } from '../ledger/index.ts';
import { type Gateway, verifyAccount } from '../payments/index.ts';
import { refundEvidence } from './stripe-evidence.ts';

type Actor = { tenant: string; buyer: string };
type Row = {
  attempt: string;
  sent_at: string | null;
  merchant: string;
  tenant: string;
  buyer: string;
  topup: string;
  cents: string;
  payment_id: string;
  refund_id: string | null;
  state: string;
};
const columns = sql`attempt,sent_at,merchant,tenant,buyer,topup,cents::text,payment_id,refund_id,state`;
export class ReturnConflict extends Error {}
const receipt = z.object({
  id: z.string().startsWith('re_'),
  object: z.literal('refund'),
  amount: z.number().int().positive(),
  currency: z.literal('cny'),
  payment_intent: z.string().startsWith('pi_'),
  metadata: z.object({
    merchant: z.string(),
    tenant: z.uuid(),
    buyer: z.uuid(),
    topup: z.uuid(),
    attempt: z.uuid(),
  }),
  status: z.enum(['succeeded', 'failed', 'canceled', 'pending', 'requires_action']),
});

async function reserve(db: Db, g: Gateway, a: Actor, id: string, reason: string, retryOf?: string) {
  return db.transaction(async (tx) => {
    const [paid] = await tx.execute<{ buyer: string; cents: string; payment_id: string }>(sql`
     SELECT buyer,cents::text,payment_id FROM topups WHERE tenant=${a.tenant} AND id=${id}
       AND merchant=${g.merchant} AND live=${g.live} AND state='paid' FOR UPDATE`);
    if (!paid || paid.buyer === a.buyer) throw new ReturnConflict();
    const wallet = `wallet:${paid.buyer}`;
    const [entry] = await tx.execute(sql`SELECT 1 FROM ledger_entries WHERE tenant=${a.tenant}
     AND event=${`topup:${id}`} AND debit='stripe_clearance' AND credit=${wallet} AND cents=${paid.cents}`);
    if (!entry) throw new ReturnConflict();
    const route = await originalFunds(tx, a.tenant, 'stripe', id, paid.buyer, retryOf);
    if (!route) throw new ReturnConflict();
    if (route === 'existing') return null;
    const [row] =
      await tx.execute<Row>(sql`INSERT INTO stripe_returns(attempt,previous,merchant,tenant,buyer,topup,payment_id,actor,cents,live,reason)
     VALUES(${route.attempt},${retryOf ?? null},${g.merchant},${a.tenant},${paid.buyer},${id},${paid.payment_id},${a.buyer},${paid.cents},${g.live},${reason})
     RETURNING ${columns}`);
    await post(
      tx,
      a.tenant,
      `return_hold:${row.attempt}`,
      route.debit,
      'stripe_refund_pending',
      BigInt(paid.cents)
    );
    return row;
  });
}

/** 只接受支付主体、币种、业务归属及全额均匹配的复核结果。 */
async function verifyAndPost(db: Db, row: Row, value: unknown) {
  const parsed = receipt.safeParse(value);
  if (!parsed.success) throw new ReturnConflict();
  const r = parsed.data;
  if (
    r.payment_intent !== row.payment_id ||
    String(r.amount) !== row.cents ||
    r.metadata.merchant !== row.merchant ||
    r.metadata.tenant !== row.tenant ||
    r.metadata.buyer !== row.buyer ||
    r.metadata.topup !== row.topup ||
    r.metadata.attempt !== row.attempt
  )
    throw new ReturnConflict();
  const state =
    r.status === 'succeeded' ? 'succeeded' : ['failed', 'canceled'].includes(r.status) ? 'failed' : 'pending';
  return db.transaction(async (tx) => {
    const [current] =
      await tx.execute<Row>(sql`SELECT ${columns} FROM stripe_returns WHERE tenant=${row.tenant}
    AND attempt=${row.attempt} AND sent_at IS NOT NULL FOR UPDATE`);
    if (!current || (current.refund_id && current.refund_id !== r.id)) throw new ReturnConflict();
    if (current.state === 'succeeded' || current.state === 'failed') return current.state;
    await tx.execute(sql`UPDATE stripe_returns SET refund_id=${r.id},state=${state},
    resolved_at=CASE WHEN ${state === 'pending'} THEN NULL ELSE clock_timestamp() END
    WHERE attempt=${row.attempt}`);
    if (state !== 'pending') {
      await settleOriginal(tx, 'stripe', row, state === 'succeeded');
    }
    return state;
  });
}

async function verifyRemote(db: Db, g: Gateway, row: Row) {
  if (row.state === 'succeeded' || row.state === 'failed') return row.state;
  await verifyAccount(g);
  let found: unknown;
  try {
    if (row.refund_id) {
      const r = await g.stripe.refunds.retrieve(row.refund_id);
      if (r.id !== row.refund_id) return row.state;
      found = r;
    } else {
      found = await refundEvidence(g, row.payment_id, 'attempt', row.attempt);
      if (!found) return row.state;
    }
  } catch {
    return row.state;
  }
  return verifyAndPost(db, row, found);
}

export async function start(db: Db, g: Gateway, a: Actor, id: string, reason: string, retryOf?: string) {
  if (a.tenant !== g.tenant) throw new ReturnConflict();
  await verifyAccount(g);
  const row = await reserve(db, g, a, id, reason, retryOf);
  if (!row) return check(db, g, a.tenant, id);
  return dispatch(db, g, row);
}
async function dispatch(db: Db, g: Gateway, row: Row) {
  if (row.sent_at || row.state !== 'unknown') return verifyRemote(db, g, row);
  const [claimed] = await db.execute(sql`UPDATE stripe_returns SET sent_at=clock_timestamp()
    WHERE tenant=${row.tenant} AND attempt=${row.attempt} AND merchant=${g.merchant} AND live=${g.live}
    AND state='unknown' AND sent_at IS NULL RETURNING attempt`);
  if (!claimed) return verifyRemote(db, g, row);
  try {
    const created = await g.stripe.refunds.create(
      {
        payment_intent: row.payment_id,
        amount: Number(row.cents),
        metadata: {
          merchant: g.merchant,
          tenant: row.tenant,
          buyer: row.buyer,
          topup: row.topup,
          attempt: row.attempt,
        },
      },
      { idempotencyKey: `accthub-return-${row.attempt}`, maxNetworkRetries: 0 }
    );
    if (created.id?.startsWith('re_')) row.refund_id = created.id;
  } catch {
    /* 创建结果未知时按原支付单查询 */
  }
  return verifyRemote(db, g, row);
}
export async function check(db: Db, g: Gateway, tenant: string, id: string) {
  if (tenant !== g.tenant) throw new ReturnConflict();
  const [row] = await db.execute<Row>(sql`SELECT ${columns} FROM stripe_returns WHERE tenant=${tenant}
   AND topup=${id} AND merchant=${g.merchant} AND live=${g.live} AND attempt=(select attempt from latest_refund_attempts where tenant=${tenant} and provider='stripe' and topup=${id})`);
  if (!row) throw new ReturnConflict();
  if (!row.sent_at) await verifyAccount(g);
  return dispatch(db, g, row);
}
export async function recoverReturns(db: Db, g: Gateway) {
  const rows = await db.execute<{ tenant: string; topup: string }>(sql`
   WITH due AS (SELECT attempt FROM stripe_returns WHERE tenant=${g.tenant} AND merchant=${g.merchant} AND live=${g.live} AND resolved_at IS NULL AND next_check<=clock_timestamp()
     ORDER BY next_check,topup LIMIT 8 FOR UPDATE SKIP LOCKED)
   UPDATE stripe_returns r SET attempts=attempts+1,next_check=clock_timestamp()+interval '2 minutes'*least(15,attempts+1)
     FROM due WHERE r.attempt=due.attempt RETURNING r.tenant,r.topup`);
  const results = await Promise.allSettled(rows.map((r) => check(db, g, r.tenant, r.topup)));
  if (results.some((r) => r.status === 'rejected')) throw new Error('原路退款复核结果不一致');
  return rows.length;
}

export async function list(db: Db, g: Gateway, tenant: string, id: string | null) {
  if (tenant !== g.tenant) throw new ReturnConflict();
  return db.execute(sql`SELECT t.id,t.cents::text,a.email,t.paid_at AS at,coalesce(r.state,'available') AS state,
   r.reason,r.refund_id AS receipt FROM topups t JOIN accounts a ON a.tenant=t.tenant AND a.buyer=t.buyer
   LEFT JOIN latest_refund_attempts a1 ON a1.tenant=t.tenant AND a1.topup=t.id AND a1.provider='stripe' LEFT JOIN stripe_returns r ON r.attempt=a1.attempt WHERE t.tenant=${tenant} AND t.state='paid' AND t.merchant=${g.merchant} AND t.live=${g.live}
   AND (${id}::uuid IS NULL OR t.id=${id})
   ORDER BY (r.resolved_at IS NULL AND r.topup IS NOT NULL) DESC,t.paid_at DESC,t.id LIMIT 50`);
}
