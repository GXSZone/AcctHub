import { randomUUID as uuid } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { tenantDatabase, withTenant } from '../database/scope.ts';
import { inspect } from '../finance/reconcile.ts';
import { compare, statement } from '../finance/statements.ts';
import { openCheckout } from './checkout.ts';
import { pricedMethods } from './fee-policy.ts';
import { preparePayment, receive } from './tenders.ts';

if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('仅限隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 1 });
const url = new URL(process.env.ACCT_TEST_URL);
url.username = 'accthub_runtime';
url.password = process.env.STORE_RUNTIME_PASSWORD;
const runtime = postgres(url.href, { max: 1 });
const db = tenantDatabase(drizzle(runtime));
afterAll(async () => {
  await runtime.end();
  await client.end();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it('手续费缺失时拦截，明确免费可付款，实扣超预算后按原规则停收且不改写旧账', async () => {
  const tenant = uuid(),
    buyer = uuid(),
    admin = uuid(),
    sku = uuid(),
    id = uuid(),
    merchant = `m-${tenant}`,
    trade = uuid().replaceAll('-', ''),
    platform = 'https://pay.example.org',
    payee = String(BigInt(`0x${uuid().slice(0, 8)}`) + 1000000000n);
  const actor = { tenant, buyer };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'buyer@example.test','member','-'),(${tenant},${admin},'admin@example.test','admin','-')`;
  await client`insert into offers(tenant,sku,title,price,cost,available,instant) values(${tenant},${sku},'测试商品',10000,9900,2,true)`;
  const open = async () => {
    const requestId = uuid();
    await openCheckout(db, actor, { sku, requestId, expectedCents: '10000', instant: true });
    return requestId;
  };
  const pay = (requestId: string, account = merchant) =>
    preparePayment(db, actor, requestId, { provider: 'epay', method: 'wxpay', cents: '10000' }, account);
  const visible = () => pricedMethods(db, tenant, ['epay_wxpay', 'epay_alipay', 'alipay'], () => merchant);
  const policy = (version: number, bps: number) =>
    vi.stubEnv('STORE_PAYMENT_FEES', JSON.stringify([{ provider: 'epay', tenant, merchant, version, bps }]));
  await withTenant(tenant, async () => {
    const first = await open();
    vi.stubEnv('STORE_PAYMENT_FEES', undefined);
    expect(await visible()).toEqual([]);
    await expect(pay(first)).rejects.toThrow('FEE_UNAVAILABLE');
    policy(1, 0);
    expect(await visible()).toEqual(['epay_wxpay', 'epay_alipay']);
    await expect(pay(first, 'other')).rejects.toThrow('FEE_UNAVAILABLE');
    await expect(
      preparePayment(db, actor, first, { provider: 'epay', method: 'wxpay', cents: '10000' }, undefined)
    ).rejects.toThrow('FEE_UNAVAILABLE');
    const p = await pay(first);
    await expect(pay(first, 'changed')).rejects.toThrow('PRICE_CHANGED');
    await client`insert into epay_topups(id,tenant,buyer,merchant,request_id,cents,state,trade_no,paid_at,origin,pid,channel) values(${id},${tenant},${buyer},${merchant},${p.requestId},10000,'paid',${trade},now()-interval '1 day',${platform},${payee},'wxpay')`;
    await db.transaction((tx) =>
      receive(tx, 'epay', { tenant, buyer, id, request_id: p.requestId, cents: '10000' })
    );
    const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const bill = statement.parse({
      tenant,
      day,
      channel: 'epay',
      complete: true,
      rows: [{ merchant, kind: 'payment', receipt: trade, cents: '10000', fee: '200' }],
    });
    expect(await compare(db, bill, admin)).toBe(0);
    expect(await compare(db, bill, admin)).toBe(0);
    const next = await open();
    expect(await visible()).toEqual([]);
    vi.stubEnv(
      'STORE_PAYMENT_FEES',
      JSON.stringify([{ provider: 'epay', tenant, merchant: '*', version: 1, bps: 0 }])
    );
    expect(await pricedMethods(db, tenant, ['epay_wxpay'], () => 'other')).toEqual(['epay_wxpay']);
    await expect(pay(next)).rejects.toThrow('FEE_UNAVAILABLE');
    policy(2, 200);
    expect(await visible()).toEqual(['epay_wxpay', 'epay_alipay']);
    await expect(pay(next)).rejects.toThrow('PRICE_CHANGED');
    expect(
      await client`select estimated_fee::int as fee from checkout_payments where tenant=${tenant}`
    ).toEqual([{ fee: 0 }]);
    expect(await client`select cents::int as fee from processing_fees where tenant=${tenant}`).toEqual([
      { fee: 200 },
    ]);
    expect((await inspect(db, tenant)).count).toBe(0);
  });
});
