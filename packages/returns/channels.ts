import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { merchants } from '../alipay/gateway.ts';
import type { Merchant } from '../alipay/index.ts';
import { type Gateway, gateways, signed, verifySigned } from '../epay/index.ts';
import { originalFunds, settleOriginal } from '../finance/refund-routing.ts';
import { post } from '../ledger/index.ts';
import { formatCny, parseCny } from '../money/index.ts';
import { ReturnConflict } from './index.ts';

type Provider = 'alipay' | 'epay';
type Actor = { tenant: string; buyer: string };
export type Row = Actor & {
  originalCents?: string;
  provider: Provider;
  merchant: string;
  topup: string;
  trade_no: string;
  cents: string;
  request_no: string;
  state: string;
};
type Attempt = Row & { attempt: string; sent_at: string | null };
export type Source = {
  partialRefunds?: boolean;
  tenant: string;
  provider: Provider;
  merchant: string;
  platform: string;
  payee: string;
  send: (row: Row) => Promise<unknown>;
  query: (row: Row) => Promise<{ receipt: string; state: 'failed' | 'succeeded' } | null>;
};

export function alipaySource(g: Merchant): Source {
  const params = (row: Row) => ({
    out_trade_no: row.topup,
    trade_no: row.trade_no,
    out_request_no: row.request_no,
  });
  return {
    tenant: g.tenant,
    provider: 'alipay',
    partialRefunds: true,
    merchant: g.merchant,
    platform: g.app,
    payee: g.seller,
    send: (row) => g.call('refund', { ...params(row), refund_amount: formatCny(BigInt(row.cents)) }),
    async query(row) {
      const value = await g.call('fastpay/refund/query', params(row));
      const data = z
        .object({
          out_trade_no: z.literal(row.topup),
          trade_no: z.literal(row.trade_no),
          out_request_no: z.literal(row.request_no),
          app_id: z.literal(g.app).optional(),
          seller_id: z.literal(g.seller).optional(),
          refund_status: z.literal('REFUND_SUCCESS'),
          refund_amount: z.string(),
          total_amount: z.string().optional(),
          refund_currency: z.literal('CNY').optional(),
          trans_currency: z.literal('CNY').optional(),
          currency: z.literal('CNY').optional(),
        })
        .parse(value);
      if (
        parseCny(data.refund_amount) !== BigInt(row.cents) ||
        (data.total_amount !== undefined &&
          parseCny(data.total_amount) !== BigInt(row.originalCents ?? row.cents))
      )
        return null;
      return { receipt: row.request_no, state: 'succeeded' };
    },
  };
}
export function epaySource(g: Gateway): Source {
  async function call(method: 'refund' | 'refundquery', fields: Record<string, string>) {
    const response = await fetch(`${g.origin}/api/pay/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
      body: new URLSearchParams(signed(g, fields)),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ReturnConflict();
    }
    if (method === 'refund') {
      await response.body?.cancel();
      return null;
    }
    const raw = z
      .record(z.string(), z.union([z.string(), z.number().int().safe(), z.null()]))
      .parse(await response.json());
    const params = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value ?? '')]));
    verifySigned(g, params);
    return params;
  }
  return {
    tenant: g.tenant,
    provider: 'epay',
    partialRefunds: g.partialRefunds === true,
    merchant: g.merchant,
    platform: g.origin,
    payee: g.pid,
    send: (row) =>
      call('refund', {
        trade_no: row.trade_no,
        out_refund_no: row.request_no,
        money: formatCny(BigInt(row.cents)),
      }),
    async query(row) {
      const result = await call('refundquery', { out_refund_no: row.request_no });
      const data = z
        .object({
          code: z.literal('0'),
          pid: z.literal(g.pid).optional(),
          currency: z.literal('CNY').optional(),
          refund_no: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
          out_refund_no: z.literal(row.request_no),
          out_trade_no: z.literal(row.topup),
          trade_no: z.literal(row.trade_no),
          status: z.enum(['0', '1']),
          money: z.string(),
        })
        .parse(result);
      if (parseCny(data.money) !== BigInt(row.cents)) return null;
      return { receipt: data.refund_no, state: data.status === '1' ? 'succeeded' : 'failed' };
    },
  };
}
export function channelGateways() {
  return [...merchants().map(alipaySource), ...gateways().map(epaySource)];
}
function scope(g: Source) {
  return g.provider === 'alipay'
    ? sql`FROM alipay_topups t WHERE t.app_id=${g.platform} AND t.seller_id=${g.payee}`
    : sql`FROM epay_topups t WHERE t.origin=${g.platform} AND t.pid=${g.payee}`;
}
function paid(g: Source) {
  return sql`SELECT t.* ${scope(g)} AND t.tenant=${g.tenant} AND t.merchant=${g.merchant} AND t.state='paid'`;
}
export async function channelList(db: Db, all: Source[], id: string | null) {
  if (!all.length) return [];
  const records = sql.join(
    all.map(
      (g) =>
        sql`SELECT t.id,t.tenant,t.buyer,t.paid_at,t.cents,${g.provider}::text AS provider FROM (${paid(g)}) t`
    ),
    sql` UNION ALL `
  );
  return db.execute(sql`SELECT p.id,p.cents::text,a.email,p.paid_at AS at,coalesce(r.state,'available') AS state,r.reason,r.refund_id AS receipt
 FROM (${records}) p JOIN accounts a ON a.tenant=p.tenant AND a.buyer=p.buyer
 LEFT JOIN latest_refund_attempts f ON f.tenant=p.tenant AND f.provider=p.provider AND f.topup=p.id
 LEFT JOIN channel_returns r ON r.attempt=f.attempt AND r.tenant=f.tenant
 WHERE (${id}::uuid IS NULL OR p.id=${id})
 ORDER BY (r.state='unknown') DESC NULLS LAST,p.paid_at DESC,p.id LIMIT 50`);
}

async function dispatch(db: Db, g: Source, row: Attempt) {
  if (row.sent_at || row.state !== 'unknown') return false;
  const [claimed] = await db.execute(sql`update channel_returns set sent_at=clock_timestamp()
 where tenant=${row.tenant} and provider=${g.provider} and merchant=${g.merchant} and attempt=${row.attempt}
 and sent_at is null and state='unknown' returning attempt`);
  if (!claimed) return false;
  await g.send(row).catch(() => null);
  return true;
}

async function verify(db: Db, g: Source, row: Attempt) {
  if (row.state !== 'unknown') return row.state;
  if (await dispatch(db, g, row)) return 'unknown';
  // 创建响应只说明申请发出。凭原申请号复核，查无记录、验签或金额不符一律冻结待核。
  const result = await g.query(row).catch(() => null);
  if (!result) return 'unknown';
  return db.transaction(async (tx) => {
    const [changed] =
      await tx.execute(sql`UPDATE channel_returns SET refund_id=${result.receipt},state=${result.state},resolved_at=clock_timestamp()
 WHERE tenant=${row.tenant} AND provider=${g.provider} AND merchant=${g.merchant} AND attempt=${row.attempt} AND state='unknown' AND sent_at is not null RETURNING topup`);
    if (!changed) {
      const [current] = await tx.execute<{ state: string }>(
        sql`SELECT state FROM channel_returns WHERE tenant=${row.tenant} AND provider=${g.provider} AND attempt=${row.attempt}`
      );
      return current.state;
    }
    await settleOriginal(tx, g.provider, row, result.state === 'succeeded');
    return result.state;
  });
}
export async function checkChannel(db: Db, g: Source, id: string) {
  const [row] =
    await db.execute<Attempt>(sql`SELECT r.* FROM latest_refund_attempts l join channel_returns r on l.tenant=r.tenant and l.attempt=r.attempt and l.provider=r.provider JOIN (${paid(g)}) t ON t.id=r.topup AND t.tenant=r.tenant AND t.merchant=r.merchant
 WHERE r.provider=${g.provider} AND r.topup=${id}`);
  if (!row) throw new ReturnConflict();
  return verify(db, g, row);
}
export async function channelReturn(
  db: Db,
  all: Source[],
  actor: Actor,
  id: string,
  reason?: string,
  retryOf?: string
) {
  const g = all.find((item) => item.tenant === actor.tenant);
  if (!g) throw new ReturnConflict();
  const [origin] = await db.execute<{ merchant: string }>(
    sql`SELECT merchant ${g.provider === 'alipay' ? sql`FROM alipay_topups` : sql`FROM epay_topups`} WHERE tenant=${actor.tenant} AND id=${id}`
  );
  const source = all.find(
    (item) =>
      item.tenant === actor.tenant && item.provider === g.provider && item.merchant === origin?.merchant
  );
  if (!source) throw new ReturnConflict();
  if (reason === undefined) return checkChannel(db, source, id);
  const row = await reserveChannelReturn(db, source, actor, id, reason, retryOf);
  if (!row) return checkChannel(db, source, id);
  await dispatch(db, source, row);
  return 'unknown';
}

export async function reserveChannelReturn(
  db: Db,
  source: Source,
  actor: Actor,
  id: string,
  reason: string,
  retryOf?: string
) {
  if (actor.tenant !== source.tenant) throw new ReturnConflict();
  return db.transaction(async (tx) => {
    const [payment] = await tx.execute<{ buyer: string; cents: string; trade_no: string }>(
      sql`${paid(source)} AND t.id=${id} FOR UPDATE`
    );
    if (!payment || payment.buyer === actor.buyer) throw new ReturnConflict();
    const wallet = `wallet:${payment.buyer}`;
    const [entry] =
      await tx.execute(sql`SELECT 1 FROM ledger_entries WHERE tenant=${actor.tenant} AND event=${`${source.provider}:${id}`}
 AND debit=${`${source.provider}_clearance`} AND credit=${wallet} AND cents=${payment.cents}`);
    if (!entry) throw new ReturnConflict();
    const route = await originalFunds(tx, actor.tenant, source.provider, id, payment.buyer, retryOf);
    if (!route) throw new ReturnConflict();
    if (route === 'existing') return null;
    const [created] =
      await tx.execute<Attempt>(sql`INSERT INTO channel_returns(attempt,previous,provider,tenant,merchant,buyer,actor,topup,trade_no,cents,reason)
 VALUES(${route.attempt},${retryOf ?? null},${source.provider},${actor.tenant},${source.merchant},${payment.buyer},${actor.buyer},${id},${payment.trade_no},${payment.cents},${reason})
 RETURNING *`);
    await post(
      tx,
      actor.tenant,
      `${source.provider}_hold:${created.attempt}`,
      route.debit,
      `${source.provider}_refund_pending`,
      BigInt(payment.cents)
    );
    return created;
  });
}
export async function recoverChannelReturns(db: Db, all: Source[]) {
  for (const g of all) {
    const rows = await db.execute<{ topup: string }>(sql`WITH due AS (
 SELECT attempt FROM channel_returns WHERE tenant=${g.tenant} AND provider=${g.provider} AND merchant=${g.merchant}
 AND resolved_at IS NULL AND next_check<=clock_timestamp() ORDER BY next_check,topup LIMIT 8 FOR UPDATE SKIP LOCKED)
 UPDATE channel_returns r SET attempts=attempts+1,next_check=clock_timestamp()+interval '2 minutes'*least(15,attempts+1)
 FROM due WHERE r.attempt=due.attempt AND r.provider=${g.provider} RETURNING r.topup`);
    for (const row of rows) await checkChannel(db, g, row.topup);
  }
}
