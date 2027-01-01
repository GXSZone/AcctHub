import { spawnSync } from 'node:child_process';
import { randomUUID as uuid } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { platformDatabase, tenantDatabase, withTenant } from '../database/scope.ts';
import { inspect } from '../finance/reconcile.ts';
import { acceptWalletRefund, refundQueue } from '../finance/refund-routing.ts';
import { balance, reconcile } from '../ledger/index.ts';
import { cancelCheckout, openCheckout } from '../store/checkout.ts';
import { preparePayment, receive } from '../store/tenders.ts';
import { channelReturn, recoverChannelReturns, type Source } from './channels.ts';

if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('仅限隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 1 });
const url = new URL(process.env.ACCT_TEST_URL);
url.username = 'accthub_runtime';
url.password = process.env.STORE_RUNTIME_PASSWORD;
const runtime = postgres(url.toString(), { max: 3 });
const db = tenantDatabase(drizzle(runtime)),
  sys = platformDatabase(drizzle(runtime));
afterAll(async () => {
  await runtime.end();
  await client.end();
});

async function late() {
  const tenant = uuid(),
    buyer = uuid(),
    admin = uuid(),
    sku = uuid(),
    requestId = uuid(),
    id = uuid(),
    merchant = `m-${tenant}`,
    trade = uuid().replaceAll('-', ''),
    platform = 'https://pay.example.org',
    payee = String(BigInt(`0x${uuid().slice(0, 8)}`) + 1000000000n);
  const customer = { tenant, buyer, role: 'member' as const },
    manager = { tenant, buyer: admin, role: 'admin' as const };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'buyer@example.test','member','-'),(${tenant},${admin},'admin@example.test','admin','-')`;
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'测试商品',10000,1000,1)`;
  const payment = await withTenant(tenant, async () => {
    await openCheckout(db, customer, { sku, requestId, expectedCents: '10000' });
    const p = await preparePayment(
      db,
      customer,
      requestId,
      {
        provider: 'epay',
        method: 'wxpay',
        cents: '10000',
      },
      merchant
    );
    await client`insert into epay_topups(id,tenant,buyer,merchant,request_id,cents,origin,pid,channel) values(${id},${tenant},${buyer},${merchant},${p.requestId},10000,${platform},${payee},'wxpay')`;
    await cancelCheckout(db, customer, requestId);
    await client`update epay_topups set state='paid',trade_no=${trade},paid_at=now() where id=${id}`;
    await db.transaction((tx) =>
      receive(tx, 'epay', { tenant, buyer, id, request_id: p.requestId, cents: '10000' })
    );
    return p.requestId;
  });
  const sent: string[] = [];
  let outcome: 'failed' | 'succeeded' | null = null;
  const source: Source = {
    tenant,
    merchant,
    platform,
    payee,
    provider: 'epay',
    send: async (r) => {
      sent.push(r.request_no);
      throw Error('受理后响应丢失');
    },
    query: async (r) =>
      outcome && sent.includes(r.request_no) ? { state: outcome, receipt: r.request_no } : null,
  };
  return {
    tenant,
    buyer,
    id,
    payment,
    sent,
    source,
    manager,
    start: (retryOf?: string) =>
      withTenant(tenant, () => channelReturn(db, [source], manager, id, '复核原退', retryOf)),
    consent: () => withTenant(tenant, () => acceptWalletRefund(db, customer, payment)),
    query: async () => withTenant(tenant, () => channelReturn(db, [source], manager, id)),
    queue: async () => withTenant(tenant, () => refundQueue(db, customer)),
    outcome: (value: typeof outcome) => {
      outcome = value;
    },
    recover: async () => {
      await client`update channel_returns set next_check=now() where tenant=${tenant} and resolved_at is null`;
      await recoverChannelReturns(sys, [source]);
    },
    book: async (wallet: bigint, due: bigint, pending: bigint) => {
      expect(await balance(sys, tenant, `wallet:${buyer}`)).toBe(wallet);
      expect(await balance(sys, tenant, `return_due:${buyer}`)).toBe(due);
      expect(await balance(sys, tenant, 'epay_refund_pending')).toBe(pending);
      expect(await reconcile(sys, tenant)).toHaveLength(0);
      expect((await inspect(sys, tenant)).count).toBe(0);
    },
  };
}

it('原退拒绝后仍欠买家全额，只有关联买家明确改退才增加钱包', async () => {
  const f = await late();
  await f.start();
  await f.book(0n, 0n, 10000n);
  expect(await f.consent()).toBe(false);
  f.outcome('failed');
  await f.recover();
  await f.start();
  expect(f.sent).toHaveLength(1);
  expect(await f.queue()).toMatchObject([{ status: 'failed' }]);
  await f.book(0n, 10000n, 0n);
  expect(await acceptWalletRefund(sys, f.manager, f.payment)).toBe(false);
  expect(await Promise.all([f.consent(), f.consent()])).toEqual([true, true]);
  expect(await f.queue()).toMatchObject([{ status: 'wallet' }]);
  await f.book(10000n, 0n, 0n);
});

it('只有复核指定的终局失败尝试才能换号，迟到复核与并发点击不能重复支付', async () => {
  const f = await late();
  await f.start();
  await f.recover();
  await f.recover();
  expect(f.sent).toHaveLength(1);
  await f.book(0n, 0n, 10000n);
  f.outcome('failed');
  await f.query();
  const [row] = await f.queue();
  expect(row.attempt).toEqual(expect.any(String));
  const retry = String(row.attempt);
  await expect(f.start(uuid())).rejects.toThrow();
  f.outcome(null);
  await Promise.all([f.start(retry), f.start(retry)]);
  expect(new Set(f.sent).size).toBe(2);
  expect(await f.consent()).toBe(false);
  await f.book(0n, 0n, 10000n);
  f.outcome('succeeded');
  await Promise.all([f.recover(), f.query()]);
  await f.start();
  expect(f.sent).toHaveLength(2);
  expect(await f.queue()).toMatchObject([{ status: 'returned' }]);
  expect(await f.consent()).toBe(false);
  await f.book(0n, 0n, 0n);
  expect(await client`select state from channel_returns where topup=${f.id} order by created_at`).toEqual([
    { state: 'failed' },
    { state: 'succeeded' },
  ]);
});

it('冻结已提交但进程未发单时由工作进程唯一领取，丢失响应后仅核对原号', async () => {
  const f = await late();
  const { reserveChannelReturn } = await import('./channels.ts');
  await withTenant(f.tenant, () => reserveChannelReturn(db, f.source, f.manager, f.id, '中断恢复'));
  expect(f.sent).toHaveLength(0);
  await expect(
    client`update channel_returns set state='succeeded',refund_id='missing',resolved_at=now() where tenant=${f.tenant} and topup=${f.id}`
  ).rejects.toMatchObject({ constraint_name: 'channel_refund_evidence' });
  await f.book(0n, 0n, 10000n);
  await Promise.all([f.recover(), f.recover()]);
  await f.recover();
  expect(f.sent).toHaveLength(1);
  f.outcome('succeeded');
  await f.recover();
  await f.book(0n, 0n, 0n);
});

function interrupt(f: Awaited<ReturnType<typeof late>>, phase: string) {
  const { merchant, platform, payee } = f.source;
  const child = spawnSync(
    process.execPath,
    ['scripts/lab/refund-interrupt.ts', phase, f.tenant, f.manager.buyer, f.id, merchant, platform, payee],
    {
      env: { ...process.env, ACCT_TEST_URL: url.href },
      windowsHide: true,
      timeout: 12000,
      encoding: 'utf8',
    }
  );
  expect(child.status, phase).toBe(73);
  return child.stdout;
}

it('真正终止冻结进程后，另一实例只发一次并按同一编号核销', async () => {
  const f = await late();
  expect(interrupt(f, 'frozen')).toBe('');
  await f.book(0n, 0n, 10000n);
  await f.recover();
  expect(f.sent).toHaveLength(1);
  f.outcome('succeeded');
  await f.recover();
  await f.book(0n, 0n, 0n);
});
it('已领取发送任务、尚无受理证据时进程退出，查空不重发、不能改退', async () => {
  const f = await late();
  expect(interrupt(f, 'before-send')).toBe('');
  await f.recover();
  await f.recover();
  expect(f.sent).toHaveLength(0);
  expect(await f.consent()).toBe(false);
  await f.book(0n, 0n, 10000n);
});
it('受理后及核对回写前两次中断，恢复仍核对原单且只结算一次', async () => {
  const f = await late();
  const accepted = interrupt(f, 'accepted');
  expect(accepted).toMatch(/^[a-f0-9]{32}$/);
  f.sent.push(accepted);
  expect(interrupt(f, 'before-write')).toEqual(accepted);
  await f.book(0n, 0n, 10000n);
  f.outcome('succeeded');
  await f.recover();
  await f.recover();
  expect(f.sent).toHaveLength(1);
  await f.book(0n, 0n, 0n);
});
