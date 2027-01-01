import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { issueSession } from '../../packages/identity/index.ts';
import { onDomain } from '../../packages/sites/index.ts';
import { createApp } from './app.ts';

if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('需要隔离测试库');
const owner = postgres(process.env.ACCT_TEST_URL, { max: 1 });
const endpoint = new URL(process.env.ACCT_TEST_URL);
endpoint.username = 'accthub_runtime';
endpoint.password = process.env.STORE_RUNTIME_PASSWORD;
const statements: string[] = [];
const runtime = postgres(endpoint.href, {
  max: 1,
  debug: (_id, sql) => {
    statements.push(sql.trim().split(/\s+/)[0].toLowerCase());
  },
});
const app = createApp(drizzle(runtime), {
  checkoutMethods: { available: () => ['alipay'], merchant: (tenant) => tenant },
});
afterAll(async () => {
  await runtime.end();
  await owner.end();
});

it('游客首屏在一个受限事务内按实际域名读取公开目录、购买权限及渠道', async () => {
  const shop = randomUUID(),
    other = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID(),
    hidden = randomUUID();
  await owner`insert into tenants(tenant,slug,brand) values(${shop},${shop},'当前商店'),(${other},${other},'另一家')`;
  await owner`insert into accounts(tenant,buyer,email,role,password_hash) values(${shop},${buyer},'user@example.invalid','admin','-')`;
  await owner`insert into offers(tenant,sku,title,price,cost,available,published) values
   (${shop},${sku},'开放',100,60,5,true),(${shop},${hidden},'未上架',100,50,2,false),(${other},${sku},'异店',199,0,4,true)`;
  await owner`insert into guest_settings(tenant,enabled,allow_branches,version,actor) values(${shop},false,true,1,${buyer})`;
  await owner`insert into guest_products(tenant,sku,enabled) values (${shop},${sku},true),(${shop},${hidden},true)`;
  const read = () =>
    onDomain('shop.example', shop, () => app.request(`https://shop.example/api/storefront?shop=${other}`));
  const result = await read();
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toContain('no-store');
  expect(statements.filter((s) => s === 'begin')).toHaveLength(1);
  expect(statements.filter((s) => s === 'commit')).toHaveLength(1);
  const data = await result.json();
  expect(data).toMatchObject({
    slug: shop,
    brand: '当前商店',
    enabled: false,
    overrides: { [sku]: true },
    methods: ['alipay'],
    offers: [{ sku, title: '开放', available: 5, price: '100' }],
  });
  expect(Object.keys(data.overrides)).toEqual([sku]);
  for (const k of ['tenant', 'actor', 'allowBranches', 'restricted', 'version'])
    expect(data).not.toHaveProperty(k);
  expect(data.offers[0]).not.toHaveProperty('cost');
  expect(JSON.stringify(data)).not.toContain(hidden);
  const customer = randomUUID();
  await owner`insert into accounts(tenant,buyer,email,role,password_hash) values(${shop},${customer},'buyer@example.invalid','member','-')`;
  const session = await issueSession(drizzle(owner), shop, customer);
  statements.length = 0;
  const member = await app.request('/api/store/catalog', { headers: { authorization: `Bearer ${session}` } });
  expect(member.status).toBe(200);
  expect(await member.json()).toMatchObject({
    slug: shop,
    methods: ['alipay'],
    offers: [{ sku, price: '100', available: 5 }],
  });
  // 认证与受租户隔离的目录各自绑定范围，费率核对不再另开平台事务。
  expect(statements.filter((s) => s === 'begin')).toHaveLength(2);
  const admin = await issueSession(drizzle(owner), shop, buyer);
  statements.length = 0;
  expect(
    (await app.request('/api/store/catalog', { headers: { authorization: `Bearer ${admin}` } })).status
  ).toBe(200);
  // 管理员读取后必须保留独立的审计事务。
  expect(statements.filter((s) => s === 'begin')).toHaveLength(3);
  expect(statements).toContain('insert');
  await owner`update offers set available=0 where tenant=${shop} and sku=${sku}`;
  expect(await (await read()).json()).toMatchObject({ offers: [{ sku, available: 0 }] });
  expect((await app.request('/api/storefront?shop=bad.name')).status).toBe(400);
  expect((await app.request(`/api/storefront?shop=${randomUUID()}`)).status).toBe(404);
  expect((await app.request(`/api/storefront?shop=${other}`)).status).toBe(200);
});

it('跨租户不能启用自营读取路径，分店、费率和授权供货必须复核可售量', async () => {
  const host = randomUUID(),
    branch = randomUUID(),
    buyer = randomUUID(),
    agent = randomUUID();
  for (const id of [host, branch]) {
    await owner`insert into tenants(tenant,slug) values(${id},${id})`;
    await owner`insert into accounts(tenant,buyer,email,role,password_hash) values
    (${id},${buyer},'admin@example.invalid','admin','-'),(${id},${agent},'agent@example.invalid','agent','-')`;
  }
  await owner`insert into branches(parent,agent,branch,administrator) values(${host},${agent},${branch},${buyer})`;
  await owner`insert into guest_settings(tenant,enabled,allow_branches,version,actor) values(${host},true,false,1,${buyer})`;
  await runtime.begin(async (tx) => {
    await tx`select set_config('accthub.tenant',${host},true)`;
    expect(await tx`select direct_catalog(${host}) as own,direct_catalog(${branch}) as other`).toMatchObject([
      { own: true, other: false },
    ]);
    await tx`select set_config('accthub.tenant',${branch},true)`;
    expect(await tx`select direct_catalog(${branch}) as own,direct_catalog(${host}) as other`).toMatchObject([
      { own: false, other: false },
    ]);
  });
  const blocked = await app.request(`/api/storefront?shop=${branch}`);
  expect(await blocked.json()).toMatchObject({ slug: branch, enabled: false, overrides: {}, methods: [] });
});
