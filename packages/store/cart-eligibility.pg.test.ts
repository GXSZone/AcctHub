import { randomUUID as uuid } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { create, type Merchant } from '../alipay/index.ts';
import { tenantDatabase, withTenant } from '../database/scope.ts';
import { reserveCart } from './cart.ts';
import { planCart } from './cart-plan.ts';
import { cancelCheckout } from './checkout.ts';
import { configureLimit, holdDelivery } from './fulfillment.ts';
import { paymentResults } from './journey.ts';
import { preparePayment } from './tenders.ts';

if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('仅限隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 1 });
const url = new URL(process.env.ACCT_TEST_URL);
url.username = 'accthub_runtime';
url.password = process.env.STORE_RUNTIME_PASSWORD;
const runtime = postgres(url.href, { max: 1 });
const db = tenantDatabase(drizzle(runtime));
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await runtime.end();
  await client.end();
});

async function setup() {
  const tenant = uuid(),
    buyer = uuid(),
    admin = uuid(),
    actor = { tenant, buyer },
    manager = { tenant, buyer: admin };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'buyer@example.test','member','-'),(${tenant},${admin},'admin@example.test','admin','-')`;
  const items = [501, 302]
    .map((price) => ({ sku: uuid(), requestId: uuid(), instant: true, expectedCents: String(price) }))
    .sort((a, b) => a.sku.localeCompare(b.sku));
  for (const item of items)
    await client`insert into offers(tenant,sku,title,price,cost,instant,available) values(${tenant},${item.sku},'测试商品',${item.expectedCents},10,true,1)`;
  const head = items[0].requestId;
  return {
    tenant,
    items,
    head,
    actor,
    plan: () =>
      planCart(
        db,
        actor,
        items.map((item) => item.sku)
      ),
    reserve: () => reserveCart(db, actor, { items }),
    pay: () => preparePayment(db, actor, head, { provider: 'alipay', cents: '803' }, tenant),
    limit: (reviewCents: string, capacity = 0, units = 0) =>
      configureLimit(db, manager, { version: 0, reviewCents, capacity, minutes: 60, units }),
    pause: () => db.transaction((tx) => holdDelivery(tx, manager, 0, true, '核对履约库存')),
    stock: async () => {
      expect(await client`select available from offers where tenant=${tenant}`).toEqual([
        { available: 1 },
        { available: 1 },
      ]);
      expect(await client`select 1 from checkout_payments where tenant=${tenant}`).toHaveLength(0);
    },
  };
}
it('要求审核的合并付款不能绕过预检，事务回滚两件库存', async () => {
  const f = await setup();
  await withTenant(f.tenant, async () => {
    await f.limit('100');
    expect(await f.plan()).toMatchObject([{ reason: 'review', channels: [] }]);
    await expect(f.reserve()).rejects.toThrow('FULFILLMENT_LIMIT');
    await f.stock();
  });
});
it.each(['单件审核', '余额不足两件的交付限额', '审核金额', '暂停交付', '暂停营业', '商品调价'])(
  '预留后%s，合并收款前重新判定，任意子单取消能释放整组',
  async (change) => {
    const f = await setup();
    await withTenant(f.tenant, async () => {
      expect(await f.plan()).toMatchObject([{ reason: null }]);
      await f.reserve();
      if (change === '单件审核') await f.limit('0', 0, 1);
      if (change === '审核金额') await f.limit('500');
      if (change === '暂停交付') await f.pause();
      if (change === '暂停营业') await client`update tenants set paused=true where tenant=${f.tenant}`;
      if (change === '余额不足两件的交付限额') await f.limit('0', 1);
      if (change === '商品调价')
        await client`update offers set price=price+1,version=version+1 where tenant=${f.tenant}`;
      await expect(f.pay()).rejects.toThrow(/FULFILLMENT_LIMIT|PAUSED|PRICE_CHANGED/);
      expect(await cancelCheckout(db, f.actor, f.items[1].requestId)).toBe(true);
      await f.stock();
    });
  }
);
it('合并支付所有子单同时携带支付组总额、原渠道尝试与本行分摊', async () => {
  const f = await setup();
  await withTenant(f.tenant, async () => {
    await f.reserve();
    const pay = await f.pay();
    expect(pay.cents).toBe('803');
    for (const item of f.items) {
      const { items } = await paymentResults(db, f.actor, 0, item.requestId);
      expect(items).toMatchObject([
        {
          cartHead: f.head,
          payments: [{ id: pay.requestId, cents: item.expectedCents, total: '803', head: f.head }],
        },
      ]);
    }
    expect(await f.pay()).toEqual(pay);
  });
});

it.each(['暂停交付', '审核收紧', '调价', '合同变化', '正常重试'])(
  '生成支付编号后%s，只有仍可履约且合同一致才首次发给渠道',
  async (change) => {
    const f = await setup();
    const merchant: Merchant = {
      tenant: f.tenant,
      merchant: f.tenant,
      active: true,
      app: f.tenant,
      seller: f.tenant,
      origin: 'https://example.test',
      call: vi.fn<Merchant['call']>(async (_method, body) => ({
        out_trade_no: body.out_trade_no,
        qr_code: 'https://qr.alipay.com/test',
      })),
      verify: () => false,
    };
    await withTenant(f.tenant, async () => {
      await f.reserve();
      const payment = await f.pay();
      const send = () => create(db, merchant, f.actor, payment.requestId, payment.cents);
      if (change === '暂停交付') await f.pause();
      if (change === '审核收紧') await f.limit('100');
      if (change === '调价')
        await client`update offers set price=price+1,version=version+1 where tenant=${f.tenant}`;
      if (change === '合同变化')
        vi.stubEnv(
          'STORE_PAYMENT_FEES',
          JSON.stringify([
            { provider: 'alipay', tenant: f.tenant, merchant: merchant.merchant, version: 2, bps: 1 },
          ])
        );
      if (change === '正常重试') {
        const first = await send();
        expect(first.state).toBe('pending');
        expect(await send()).toEqual(first);
        expect(merchant.call).toHaveBeenCalledTimes(1);
        return;
      }
      await expect(send()).rejects.toThrow(/FULFILLMENT_LIMIT|PAUSED|PRICE_CHANGED|FEE_UNAVAILABLE/);
      expect(merchant.call).not.toHaveBeenCalled();
      expect(await client`select 1 from alipay_topups where tenant=${f.tenant}`).toHaveLength(0);
      expect(await cancelCheckout(db, f.actor, f.head)).toBe(true);
      expect(await client`select closure from checkout_payments where tenant=${f.tenant}`).toEqual([
        { closure: 'not_issued' },
      ]);
    });
  }
);
