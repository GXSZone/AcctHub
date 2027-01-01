import { randomUUID as uuid } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { platformDatabase, tenantDatabase, withTenant } from '../database/scope.ts';
import { post } from '../ledger/index.ts';
import { cancelCheckout, openCheckout, preflight } from './checkout.ts';
import { listingReadiness } from './readiness.ts';

it('分店仅读本店计价结果，平台、预检、诊断与保本冻结共用同一份规则', async () => {
  if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('仅限隔离测试库');
  const client = postgres(process.env.ACCT_TEST_URL, { max: 1 });
  const url = new URL(process.env.ACCT_TEST_URL);
  url.username = 'accthub_runtime';
  url.password = process.env.STORE_RUNTIME_PASSWORD;
  const runtime = postgres(url.href, { max: 1 });
  const db = tenantDatabase(drizzle(runtime)),
    sys = platformDatabase(drizzle(runtime));
  const tenant = uuid(),
    parent = uuid(),
    agent = uuid(),
    admin = uuid(),
    sku = uuid(),
    buyer = uuid();
  const owner = { tenant, buyer: admin, role: 'admin' as const },
    customer = { tenant, buyer };
  try {
    await client`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${parent},${parent})`;
    await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'buyer@example.test','member','-'),(${tenant},${admin},'admin@example.test','admin','-'),(${parent},${agent},'agent@example.test','agent','-')`;
    await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'测试商品',10000,1000,10)`;
    await client`insert into branches(parent,agent,branch,administrator) values(${parent},${agent},${tenant},${admin})`;
    await post(sys, parent, 'initial', 'cash', `wallet:${agent}`, 5000n);
    await post(sys, tenant, 'initial', 'promo_expense', `promo:${buyer}`, 9300n);
    const fee = sql`select (listing_fee(${tenant},${sku},10000)).cents::text fee`;
    const verify = async (amount: string) => {
      expect(await db.execute(fee)).toMatchObject([{ fee: amount }]);
      expect(await sys.execute(fee)).toMatchObject([{ fee: amount }]);
      expect(await db.execute(sql`select * from shop_fee_rules where tenant=${parent}`)).toHaveLength(0);
      expect(await listingReadiness(sys, owner, sku, ['alipay'], async () => undefined)).toMatchObject({
        fee: amount,
        feeRevision: amount === '0' ? null : 1,
      });
    };
    await withTenant(tenant, async () => {
      await verify('0');
      await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${parent},${agent},201,0,1,true)`;
      await verify('201');
      expect(await preflight(db, customer, sku)).toMatchObject({ promoAvailable: '8799' });
      const requestId = uuid();
      await openCheckout(db, customer, { sku, requestId, expectedCents: '10000', promoCents: '8799' });
      expect(await client`select cents::text as fee from shop_fees where request_id=${requestId}`).toEqual([
        { fee: '201' },
      ]);
      await cancelCheckout(db, customer, requestId);
      await client`insert into shop_plans(tenant,branch,plan,actor) values(${parent},${tenant},'basic',${agent})`;
      await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled,plan) values(${parent},${agent},0,300,1,true,'basic')`;
      await verify('300');
      await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled,branch) values(${parent},${agent},10,400,1,true,${tenant})`;
      await verify('410');
      await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled,branch,sku,cap) values(${parent},${agent},10,400,1,true,${tenant},${sku},120)`;
      await verify('120');
      expect(await db.execute(sql`select * from listing_fee(${tenant},${sku},10000)`)).toEqual([
        { cents: '120', revision: 1 },
      ]);
      await client`update shop_fee_rules set enabled=false where tenant=${parent} and sku=${sku}`;
      await verify('410');
      expect(
        await db.execute(sql`select (listing_fee(${tenant},${uuid()},10000)).cents as fee`)
      ).toMatchObject([{ fee: null }]);
    });
    expect(await withTenant(parent, () => db.execute(fee))).toMatchObject([{ fee: null }]);
  } finally {
    await runtime.end();
    await client.end();
  }
});
