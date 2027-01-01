import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { expect } from '@playwright/test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../apps/api/app.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../packages/database/scope.ts';
import { createTenant, hash } from '../packages/identity/index.ts';
import { post } from '../packages/ledger/index.ts';
import { alipaySource, channelReturn, checkChannel } from '../packages/returns/channels.ts';
import { setForm } from '../packages/store/forms.ts';
import { localGateway } from './classic-gateway.ts';
import { declineRefund } from './classic-refund.ts';
import { tradeParity } from './classic-trade.ts';

const url = process.env.ACCT_TEST_URL;
if (!url?.startsWith('postgres://accthub_runtime:') || new URL(url).hostname !== '127.0.0.1')
  throw new Error('仅可在隔离测试库验证交易');
const client = postgres(url, { max: 4 });
const db = drizzle(client);
const all = platformDatabase(db);
const scoped = tenantDatabase(db);
async function seed() {
  const [installed] = await all.execute<{ tenant: string; buyer: string }>(
    sql`select tenant,buyer from tenants join accounts using(tenant) where slug='main' and role='admin'`
  );
  const owner = installed ?? (await createTenant(all, 'main', 'owner@example.invalid', randomUUID()));
  const { tenant, buyer } = owner;
  const sku = randomUUID(),
    mixed = randomUUID(),
    one = randomUUID(),
    two = randomUUID();
  await withTenant(tenant, () =>
    scoped.transaction(async (tx) => {
      await tx.execute(sql`insert into offers(tenant,sku,title,price,cost,instant,available) values
    (${tenant},${sku},'月度授权',3890,200,false,12),(${tenant},${mixed},'混合支付授权',5580,200,false,12),
    (${tenant},${one},'视频会员',1990,200,true,12),(${tenant},${two},'协作空间',2590,200,true,12)`);
      await tx.execute(sql`update offers set summary='本店月度授权',risk_notice='每份限一台设备',description='按自然月提供授权'
      where tenant=${tenant} and sku=${sku}`);
      await post(tx, tenant, 'opening:browser', 'inventory', 'equity', 9600n);
      await setForm(tx, { tenant, buyer, role: 'admin' }, sku, {
        revision: 0,
        days: 3,
        fields: [{ label: '用途', kind: 'text', required: true, limit: 80, options: [] }],
      });
      await tx.execute(sql`insert into coupons(tenant,code,cents,issued_by,expires_at,quota,remaining) values
   (${tenant},'BETA1',50,${buyer},now()+interval '1 day',10,10),
   (${tenant},'BETA2',100,${buyer},now()+interval '1 day',10,10)`);
    })
  );
  const sibling = await createTenant(all, 'other-store', 'owner@example.invalid', randomUUID());
  await withTenant(sibling.tenant, () =>
    scoped.execute(sql`
    insert into offers(tenant,sku,title,price,cost,instant,available) values
    (${sibling.tenant},${sku},'跨店同款',4000,0,false,12)`)
  );
  return { owner, sku, mixed, one, two };
}

async function run() {
  const { owner, sku, mixed, one, two } = await seed();
  const { tenant } = owner;
  const gateway = await localGateway(tenant);
  try {
    const app = createApp(db, { gateways: { alipay: [gateway.merchant], epay: [], stripe: [] } });
    const root = './apps/web/dist';
    const index = readFileSync(`${root}/index.html`, 'utf8');
    app.use('/*', serveStatic({ root }));
    app.get('*', (c) => (c.req.path.startsWith('/api/') ? c.notFound() : c.html(index)));
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    try {
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const receipt = async (id: string) => {
        const [row] = await withTenant(tenant, () =>
          scoped.execute<{ id: string; state: string; cents: string }>(
            sql`select id,state,cents::text from alipay_topups where tenant=${tenant} and request_id=${id}`
          )
        );
        assert.ok(row);
        return row;
      };
      await tradeParity(origin, async (kind) => {
        const email = `${kind}@example.invalid`,
          password = randomUUID(),
          buyer = randomUUID();
        const encoded = await hash(password);
        await withTenant(tenant, () =>
          scoped.transaction(async (tx) => {
            await tx.execute(
              sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${buyer},${email},${encoded},'member')`
            );
            await post(tx, tenant, `receipt:${buyer}`, 'cash', `wallet:${buyer}`, 5000n);
          })
        );
        return {
          sku,
          mixed,
          pair: [one, two],
          total: '4580',
          coupon: ['BETA1', 'BETA2'],
          best: '3790',
          method: 'alipay',
          decline: (payment) => declineRefund(db, payment),
          async answer(page) {
            await page.locator('[name=answer-0]').fill('订单验收');
          },
          async visitOtherShop(page) {
            await page.goto(`${origin}/?shop=other-store`);
            const other = page.locator(`a[href^="/item/${sku}"]`).first();
            await expect(other).toContainText('跨店同款');
            await other.click();
            await expect(page).toHaveURL(`${origin}/item/${sku}?shop=other-store`);
            await page.reload();
            await expect(page.locator('main h1').first()).toContainText('跨店同款');
            await page.locator('main a[href="/?shop=other-store"]').first().click();
            await expect(other).toContainText('跨店同款');
          },
          async signIn(page) {
            await page.locator('#auth-email').fill(email);
            await page.locator('#auth-password').fill(password);
            await page.locator('dialog[open] form:has(#auth-email) button[type=submit]').click();
          },
          async cashier(page) {
            await expect(page.locator('dialog[open] img[alt="收款二维码"]')).toBeVisible();
          },
          async dismiss(page) {
            await page.getByRole('button', { name: '关闭收银台' }).click();
          },
          async pay(page, attempt) {
            const row = await receipt(attempt.requestId);
            assert.equal(row.state, 'pending');
            assert.equal(row.cents, attempt.cents);
            gateway.pay(row.id, attempt.cents);
            const check = page.waitForResponse((r) => r.url() === `${origin}/api/alipay/${row.id}/check`);
            await page.getByRole('button', { name: /我已付款/ }).click();
            assert.equal((await check).status(), 200);
            assert.equal((await receipt(attempt.requestId)).state, 'paid');
            await expect(page.locator('dialog[open] img[alt="收款二维码"]')).toHaveCount(0);
          },
          async returned(page, id) {
            const row = await receipt(id);
            const source = alipaySource(gateway.merchant);
            await withTenant(tenant, async () => {
              assert.equal(await channelReturn(scoped, [source], owner, row.id, '原支付退回'), 'unknown');
              assert.equal(await checkChannel(scoped, source, row.id), 'succeeded');
            });
            await page.reload();
            await page.locator('[data-guest-orders] summary').filter({ hasText: '订单详情' }).first().click();
            await expect(page.locator('[data-guest-orders]')).toContainText('已原路退回');
          },
        };
      });
    } finally {
      server.close();
      await once(server, 'close');
    }
  } finally {
    await gateway.close();
  }
}
try {
  await run();
} finally {
  await client.end();
}
