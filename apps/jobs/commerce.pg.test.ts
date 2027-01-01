import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { processNext } from '../../packages/jobs/timeline.ts';
import { post } from '../../packages/ledger/index.ts';
import { checkoutCart } from '../../packages/store/cart.ts';
import { openCheckout } from '../../packages/store/checkout.ts';
import { commerceTasks, drainTimeline } from './commerce.ts';

it('没有前台请求也能交付合并订单的全部时间线并释放过期预留', async () => {
  if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('仅限临时库');
  const url = new URL(process.env.ACCT_TEST_URL);
  const client = postgres(url.href, { max: 1 });
  url.username = 'accthub_runtime';
  url.password = process.env.STORE_RUNTIME_PASSWORD;
  const runtime = postgres(url.href, { max: 1 });
  const root = drizzle(runtime);
  const db = tenantDatabase(root);
  const tenant = randomUUID(),
    buyer = randomUUID(),
    actor = { tenant, buyer };
  try {
    await client`insert into tenants(tenant,slug)values(${tenant},${tenant})`;
    await client`insert into accounts(tenant,buyer,email,password_hash)values(${tenant},${buyer},'timeline@example.test','-')`;
    const items = [501, 302].map((price) => ({
      sku: randomUUID(),
      requestId: randomUUID(),
      expectedCents: String(price),
      instant: true,
    }));
    for (const i of items)
      await client`insert into offers(tenant,sku,title,price,cost,available,instant)
  values(${tenant},${i.sku},'授权',${i.expectedCents},50,2,true)`;
    await withTenant(tenant, async () => {
      await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 803n);
      await checkoutCart(db, actor, { id: randomUUID(), items });
      await openCheckout(db, actor, { ...items[0], requestId: randomUUID() });
    });
    await client`update checkouts set expires_at=now()-interval '1 second' where tenant=${tenant}`;
    const next = (id: string) => withTenant(id, () => processNext(db, id));
    const task = commerceTasks(db).find((x) => x.name === 'checkouts');
    if (!task) throw new Error('未注册收银台任务');
    await withTenant(tenant, task.run);
    const stop = new AbortController();
    // 仅消费当前场景。核对预算边界和下一轮续跑，不替同库其他用例处理或判死其任务。
    const drain = () => withTenant(tenant, () => drainTimeline(db, stop.signal, next, 2));
    expect(await drain()).toBe(2);
    expect(await drain()).toBe(2);
    expect(await drain()).toBe(0);
    expect(await client`select state from checkouts where tenant=${tenant}`).toEqual([{ state: 'expired' }]);
    expect(
      await client`select state,count(*)::int as n from purchase_timeline where tenant=${tenant} group by state order by state`
    ).toMatchObject([
      { state: 'claimed', n: 2 },
      { state: 'reserved', n: 2 },
    ]);
    expect(await client`select 1 from jobs where tenant=${tenant} and status<>'done'`).toHaveLength(0);
    stop.abort();
    expect(await drain()).toBe(0);
  } finally {
    await runtime.end();
    await client.end();
  }
});
