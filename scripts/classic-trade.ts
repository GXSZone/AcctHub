import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { expect as check, chromium, firefox, type Page, type Route, webkit } from '@playwright/test';
import { waitForMemory } from './temporary-postgres.ts';

const expect = check.configure({ timeout: 15000 });
type Attempt = { requestId: string; cents: string };
type Fixture = {
  sku: string;
  mixed: string;
  pair: [string, string];
  total: string;
  coupon: [string, string];
  best: string;
  method: string;
  answer?: (page: Page) => Promise<void>;
  visitOtherShop?: (page: Page) => Promise<void>;
  signIn: (page: Page) => Promise<void>;
  cashier: (page: Page) => Promise<void>;
  dismiss: (page: Page) => Promise<void>;
  pay: (page: Page, attempt: Attempt) => Promise<void>;
  returned: (page: Page, id: string) => Promise<void>;
  decline: (payment: string) => Promise<(consented: boolean) => Promise<void>>;
};
const launches = {
  chromium: () => chromium.launch(),
  firefox: () => firefox.launch(),
  webkit: () => webkit.launch(),
  chrome: () => chromium.launch({ channel: 'chrome' }),
  msedge: () => chromium.launch({ channel: 'msedge' }),
};
type Kind = keyof typeof launches;
function projects() {
  const requested = (process.env.PLAYWRIGHT_PROJECTS ?? 'chromium,firefox,webkit')
    .split(',')
    .map((v) => v.trim());
  const names = new Set(requested);
  for (const name of names) assert.ok(Object.hasOwn(launches, name), '未知测试浏览器');
  if (process.env.CI)
    for (const kind of ['chromium', 'firefox', 'webkit']) assert.ok(names.has(kind), 'CI 必须跑完三个浏览器');
  return [...names] as Kind[];
}
type Setup = (kind: Kind) => Promise<Fixture>;
const dialog = 'dialog[open][aria-labelledby="acct-confirm-title"]';
const confirm = (page: Page) => page.locator(`${dialog} button`).last();

function observe(page: Page) {
  const errors: string[] = [];
  const traffic: { path: string; at: number; bytes: number }[] = [];
  const started: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith('/api/')) started.push(path);
  });
  page.on('pageerror', (error) => {
    const scrub = (text: string) =>
      text
        .replace(/https?:\/\/[^/\s]+/g, '')
        .replace(/[?#]\S*/g, '')
        .replace(/[a-f\d-]{24,}/gi, '*')
        .slice(0, 180);
    const message = scrub(`${error.name} ${error.message}`);
    console.error('页面异常', scrub(page.url()), message, scrub(error.stack ?? ''));
    errors.push(message);
  });
  page.on('dialog', (d) => {
    errors.push(d.type());
    void d.dismiss();
  });
  page.on('requestfinished', async (r) => {
    const path = new URL(r.url()).pathname;
    if (!path.startsWith('/api/')) return;
    const timing = r.timing();
    const size = await r.sizes().catch(() => null);
    traffic.push({ path, at: Math.ceil(timing.responseEnd), bytes: size?.responseBodySize ?? 0 });
  });
  return { errors, traffic, started };
}
// 只留本地回环测试的合成订单画面，不保存收银凭据、会话或请求数据。
async function capture(page: Page, name: string) {
  const directory = process.env.CLASSIC_TRADE_DIR;
  if (!directory || page.context().browser()?.browserType().name() !== 'chromium') return;
  assert.equal(new URL(page.url()).hostname, '127.0.0.1');
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page.screenshot({ path: resolve(directory, `${name}.png`), animations: 'disabled', caret: 'hide' });
}
async function fit(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    .toBeTruthy();
}
async function stressFrame(page: Page) {
  if (page.context().browser()?.browserType().name() !== 'webkit' || process.env.ACCT_FRAME_LOAD !== '1')
    return;
  return page.evaluateHandle(() => {
    let last = performance.now(),
      worst = 0,
      frames = 0;
    const start = last;
    let stop = false;
    function busy() {
      if (stop) return;
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      frames++;
      if (now - start > 60000) return;
      while (performance.now() - now < 28) Math.sqrt(performance.now());
      requestAnimationFrame(busy);
    }
    requestAnimationFrame(busy);
    return () => {
      stop = true;
      return { frames, worst };
    };
  });
}
async function measure(load: Awaited<ReturnType<typeof stressFrame>>, label: string) {
  if (!load) return;
  const result = await load.evaluate((stop) => stop());
  await load.dispose();
  assert.ok(result.frames > 1);
  console.log('WebKit 主线程负载', label, '帧数', result.frames, '最大间隔毫秒', Math.round(result.worst));
}
async function checkoutFailure(page: Page, origin: string, sku: string) {
  const chunk = '**/assets/ProductCheckoutForm-*.js';
  const writes: string[] = [];
  const track = (r: import('@playwright/test').Request) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === 'POST' && (path === '/api/checkout' || path.endsWith('/payments'))) writes.push(path);
  };
  const fail = (r: Route) => r.abort('failed');
  page.on('request', track);
  await page.route(chunk, fail);
  const retry = page.locator('[data-checkout-unavailable]');
  try {
    await Promise.all([
      page.waitForEvent('requestfailed', (r) => r.url().includes('/assets/ProductCheckoutForm-')),
      page.goto(`${origin}/item/${sku}`),
    ]);
    await expect(retry.getByRole('alert')).toBeVisible();
    await expect(page.locator('main h1').first()).toBeVisible();
    await expect(page.locator('[data-cart-entry]')).toBeVisible();
    await expect(page.locator('[data-guest-submit]')).toHaveCount(0);
  } finally {
    await page.unroute(chunk, fail);
  }
  try {
    await retry.getByRole('button').click();
    await expect(page.locator('[data-guest-email]')).toBeVisible();
    await expect(retry).toHaveCount(0);
    assert.deepEqual(writes, []);
  } finally {
    page.off('request', track);
  }
}
// 只在隔离站注入异常。第一次结果未知后，换邮箱、再提交与另一标签新增订单均不能改变恢复目标。
async function uncertainGuest(page: Page, origin: string, f: Fixture) {
  const checkout = `${origin}/api/checkout`;
  let writes = 0;
  let id = '';
  const start = `${origin}/api/guest/start`;
  await page.route(start, (route) =>
    route.fulfill({ json: { token: route.request().postDataJSON().secret } })
  );
  await page.route(checkout, (route) => {
    writes++;
    id = route.request().postDataJSON().requestId;
    return route.fulfill({ status: 503, json: { code: 'INTERNAL' } });
  });
  try {
    await page.goto(`${origin}/item/${f.sku}?gb=expired`);
    await expect(page.getByText('按普通价购买', { exact: true })).toBeVisible();
    await expect(page.locator('[data-guest-submit]')).toHaveCount(0);
    await page.getByText('按普通价购买', { exact: true }).click();
    const email = page.locator('[data-guest-email]');
    await email.fill('original@example.invalid');
    await f.answer?.(page);
    await page.locator(`[data-payment-method="${f.method}"]`).click();
    const submit = page.locator('[data-guest-submit]');
    await submit.click();
    await expect(page.getByText('未能确认支付状态，请先查单再重试。', { exact: true }).first()).toBeVisible();
    await email.fill('changed@example.invalid');
    await expect(submit).toBeDisabled();
    await page.evaluate((id) => {
      const key = Object.keys(localStorage).find(
        (k) => k.startsWith('accthub.guest.receipt.') && k.endsWith(id)
      );
      if (!key) throw new Error('未保留恢复凭据');
      const row = JSON.parse(localStorage.getItem(key) ?? 'null');
      const next = crypto.randomUUID();
      localStorage.setItem(
        key.slice(0, -id.length) + next,
        JSON.stringify({
          ...row,
          email: 'other@example.invalid',
          token: crypto.randomUUID(),
          requestId: next,
          saved: row.saved + 1,
        })
      );
    }, id);
    await page.route(`${origin}/api/guest/receipt`, (route) =>
      route.fulfill({ json: { sku: f.sku, slug: 'main', requestId: id, orders: [] } })
    );
    await page.getByText('恢复上次结账', { exact: true }).click();
    await expect(page.locator('[data-guest-orders] option:checked')).toContainText(
      'original@example.invalid'
    );
    assert.equal(new URL(page.url()).searchParams.get('request'), id);
    assert.equal(writes, 1);
  } finally {
    await page.close();
  }
}
async function guest(page: Page, origin: string, f: Fixture) {
  await page.goto(`${origin}/item/${f.sku}`);
  await page.locator('[data-guest-email]').fill('checkout@example.invalid');
  await f.answer?.(page);
  await page.locator(`[data-payment-method="${f.method}"]`).click();
  const reservation = page.waitForResponse(
    (r) => r.url() === `${origin}/api/checkout` && r.request().method() === 'POST'
  );
  const payment = page.waitForResponse(
    (r) => r.url().endsWith('/payments') && r.request().method() === 'POST'
  );
  await page.locator('[data-guest-submit]').click();
  const reserved = await reservation;
  assert.equal(reserved.status(), 200);
  if (f.answer)
    assert.deepEqual(reserved.request().postDataJSON().form, { revision: 1, values: ['订单验收'] });
  const response = await payment;
  assert.equal(response.status(), 200);
  const attempt = (await response.json()) as Attempt;
  await page.waitForURL(/\/orders(?:\?|$)/);
  await f.cashier(page);
  await fit(page);
  await f.dismiss(page);
  await page.reload();
  await page.locator('[data-guest-pay]').first().click();
  await f.cashier(page);
  await f.pay(page, attempt);
  const action = page.locator('[data-guest-orders] [data-guest-action=refund]').first();
  await expect(action).toBeVisible();
  const load = await stressFrame(page);
  await action.click();
  await expect(confirm(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm(page)).toHaveCount(0);
  const finish = page.waitForResponse((r) => r.url().endsWith('/refund') && r.request().method() === 'POST');
  await action.click();
  await confirm(page).click();
  const done = await finish;
  assert.equal(done.status(), 200);
  const order = await done.json();
  assert.equal(order.state, 'refunded');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('accthub.store.session')), null);
  await measure(load, '游客退款');
  await f.returned(page, attempt.requestId);
}
async function identity(page: Page, origin: string, f: Fixture) {
  await page.goto(origin);
  await page
    .getByRole('button', { name: /登录.*注册/ })
    .first()
    .click();
  await f.signIn(page);
  const account = page.locator('[aria-controls="acct-header-account-menu"]').first();
  await expect(account).toBeVisible();
  const path = '**/api/auth/me';
  for (const cause of ['503', 'offline']) {
    const fail = (route: Route) =>
      cause === '503' ? route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }) : route.abort('failed');
    await page.route(path, fail);
    await page.goto(`${origin}/item/${f.sku}`);
    const retry = page.getByRole('button', { name: '重新验证' });
    await expect(retry).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('无法确认登录状态');
    await expect(page.locator('[data-guest-submit]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /登录.*注册/ })).toHaveCount(0);
    assert.ok(await page.evaluate(() => !!sessionStorage.getItem('accthub.store.session')));
    if (cause === '503') await capture(page, 'session-retry');
    await page.unroute(path, fail);
    await retry.click();
    await expect(account).toBeVisible();
  }
  const broken = (route: Route) => route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
  await page.route('**/api/store/catalog', broken);
  const [catalog] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/api/store/catalog`),
    page.goto(`${origin}/item/${f.sku}`),
  ]);
  assert.equal(catalog.status(), 503);
  await expect(page.getByRole('alert')).toContainText('暂时无法加载商品');
  await expect(account).toBeVisible();
  await expect(page.locator('[data-guest-submit]')).toHaveCount(0);
  await page.unroute('**/api/store/catalog', broken);
  const [fresh] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/api/store/catalog`),
    page.getByRole('button', { name: '重新加载' }).click(),
  ]);
  assert.equal(fresh.status(), 200);
  await expect(page.locator('#order-coupon')).toBeVisible();
  await expect(page.locator('[data-guest-submit]')).toHaveCount(0);
  await expect(account).toBeVisible();
}
async function pricing(page: Page, origin: string, f: Fixture) {
  let release!: () => void;
  const blocked = new Promise<void>((finish) => {
    release = finish;
  });
  let seen = 0;
  const articles = async (route: Route) => {
    seen++;
    await blocked;
    await route.continue();
  };
  await page.route('**/api/shops/*/articles?kind=notice', articles);
  const before = Date.now();
  try {
    await page.goto(`${origin}/item/${f.sku}`, { waitUntil: 'domcontentloaded' });
    const coupon = page.locator('#order-coupon');
    await coupon.fill(f.coupon.join('，'));
    const ready = Date.now() - before;
    const quoted = page.waitForResponse((r) => r.url() === `${origin}/api/quote`);
    await coupon.press('Enter');
    const response = await quoted;
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON().coupons, f.coupon);
    const offer = await response.json();
    assert.equal(offer.selected, f.coupon[1]);
    assert.equal(offer.price, f.best);
    await expect.poll(() => seen).toBeGreaterThan(0);
    release();
    const summary = page.locator('[data-price-summary]');
    await expect(summary).toContainText((Number(f.best) / 100).toFixed(2));
    await expect(summary).toContainText(`优惠券 · ${f.coupon[1]}`);
    await expect(summary).not.toContainText('代理折扣');
    await expect(page.locator('[data-live-stock]')).toHaveText(/^\d+$/);
    await expect(page.locator('[data-delivered]')).toHaveText('0');
    if (f.answer) {
      for (const line of ['本店月度授权', '每份限一台设备', '按自然月提供授权'])
        await expect(page.getByText(line, { exact: true })).toHaveCount(1);
    }
    const submit = page.locator('main button[type="submit"]').last();
    await expect(submit).toBeVisible();
    const contact = page.locator('button[aria-controls="acct-floating-support-panel"]');
    await expect(contact).toBeVisible();
    const edge = await contact.boundingBox();
    const payment = await submit.boundingBox();
    assert.ok(edge && payment);
    assert.ok(
      payment.x + payment.width <= edge.x ||
        payment.y + payment.height <= edge.y ||
        edge.y + edge.height <= payment.y,
      '客服遮挡支付按钮'
    );
    await expect(page.locator('[data-payment-method=balance]')).toContainText('钱包');
    await fit(page);
    return ready;
  } finally {
    release();
    await page.unroute('**/api/shops/*/articles?kind=notice', articles);
  }
}
async function delayedCoupon(page: Page, origin: string, f: Fixture) {
  const notices = '**/api/shops/*/articles?kind=notice';
  const quote = '**/api/quote';
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fail = (r: Route) => r.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
  const first = async (r: Route) => {
    if (r.request().postDataJSON().coupons?.[0] !== f.coupon[0]) return r.continue();
    const original = await r.fetch();
    await blocked;
    await r.fulfill({ response: original });
  };
  await page.route(notices, fail);
  await page.route(quote, first);
  try {
    await page.goto(`${origin}/item/${f.sku}`);
    const field = page.locator('#order-coupon');
    const use = page.getByRole('button', { name: '使用', exact: true });
    await field.fill(f.coupon[0]);
    await use.click();
    await expect(use).toBeDisabled();
    await expect(page.locator('main button[type=submit]').last()).toBeDisabled();
    await field.fill(f.coupon[1]);
    await expect(use).toBeEnabled();
    await use.click();
    const total = (Number(f.best) / 100).toFixed(2);
    await expect(page.locator('main')).toContainText(total);
    const earlier = page.waitForResponse(
      (r) => r.url() === `${origin}/api/quote` && r.request().postDataJSON().coupons[0] === f.coupon[0]
    );
    release();
    await earlier;
    await expect(page.locator('main [role=status]').filter({ hasText: f.coupon[1] })).toBeVisible();
    await expect(page.locator('main')).toContainText(total);
    await field.clear();
    await expect(page.locator('main')).not.toContainText(total);
  } finally {
    release();
    await page.unroute(quote, first);
    await page.unroute(notices, fail);
  }
}
// 只改变本地测试页收到的支付总额，不改变库存、支付单或账本。
async function wrongAmount(page: Page, attempt: Attempt) {
  const pattern = '**/api/checkout/results?id=*';
  const history = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: '商品支付结果' }) })
    .last();
  const resume = history.getByRole('button', { name: /前往官方收银台完成支付/ });
  let altered = 0;
  const writes: string[] = [];
  const track = (r: import('@playwright/test').Request) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === 'POST' && path.startsWith('/api/')) writes.push(path);
  };
  const corrupt = async (route: Route) => {
    const response = await route.fetch();
    const data = await response.json();
    for (const item of data.items)
      for (const p of item.payments)
        if (p.id === attempt.requestId) {
          p.total = (BigInt(attempt.cents) + 1n).toString();
          altered++;
        }
    await route.fulfill({ response, json: data });
  };
  await page.route(pattern, corrupt);
  page.on('request', track);
  try {
    await resume.first().click();
    await expect(history.getByRole('alert')).toContainText('请勿重复付款');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(resume.last()).toBeDisabled();
    await expect(history).not.toContainText('请完成在线付款');
    await expect(page.getByRole('heading', { name: '最近充值' })).toHaveCount(0);
    await capture(page, 'payment-mismatch');
    assert.equal(altered, 1);
    await history.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(history.getByRole('alert')).toHaveCount(0);
    await expect(resume.last()).toBeEnabled();
    assert.deepEqual(writes, []);
  } finally {
    page.off('request', track);
    await page.unroute(pattern, corrupt);
  }
}
async function combined(page: Page, origin: string, f: Fixture) {
  for (const sku of f.pair) {
    await page.goto(`${origin}/item/${sku}`);
    await page.locator('[data-cart-add]').click();
    await expect(page.locator('[data-cart-entry] a').first()).toBeFocused();
  }
  await page.locator('[data-cart-entry] a').first().click();
  const pay = page
    .locator('[data-cart-payment] button')
    .filter({ hasText: /alipay|支付宝/i })
    .first();
  await pay.click();
  const payment = page.waitForResponse(
    (r) => r.url().endsWith('/payments') && r.request().method() === 'POST'
  );
  await confirm(page).click();
  const response = await payment;
  assert.equal(response.status(), 200);
  const attempt = (await response.json()) as Attempt;
  assert.equal(attempt.cents, f.total);
  await f.cashier(page);
  const held = page.locator('[data-cart-sku]');
  const cancel = held.getByRole('button', { name: '取消预留' });
  const rechecked = page.waitForResponse((r) => r.url().startsWith(`${origin}/api/checkout/cart-status?`));
  await f.dismiss(page);
  assert.equal((await rechecked).status(), 200);
  // 关闭时会主动核对预留。确认已回到可操作状态后再独立检查冷启动恢复。
  await expect(cancel).toBeEnabled();
  await page.reload();
  await expect(held).toHaveCount(2);
  await expect(cancel).toBeEnabled();
  // 打开确认框后放弃取消不得发送任何查单或写请求，随即跳走时旧页面也不能再发单。
  const onCart: string[] = [];
  const observeCart = (r: import('@playwright/test').Request) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith('/api/checkout/') || path.startsWith('/api/guest/cart-status')) onCart.push(path);
  };
  page.on('request', observeCart);
  await cancel.click();
  await expect(page.locator(dialog)).toContainText('整组');
  await expect(page.locator(dialog).getByRole('button', { name: '暂不取消' })).toBeVisible();
  await capture(page, 'group-cancel');
  await page.keyboard.press('Escape');
  await expect(page.locator(dialog)).toHaveCount(0);
  await expect(cancel).toBeFocused();
  await expect(cancel).toBeEnabled();
  await page.goto(`${origin}/account/recharge`, { waitUntil: 'commit' });
  page.off('request', observeCart);
  assert.deepEqual(onCart, []);
  const resume = page.getByRole('button', { name: /前往官方收银台完成支付/ });
  await expect(resume).toHaveCount(2);
  await wrongAmount(page, attempt);
  const load = await stressFrame(page);
  const [pending] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/api/checkout/intents/${attempt.requestId}`),
    resume.last().click(),
  ]);
  assert.equal(pending.status(), 200);
  await f.cashier(page);
  const history = await pending.json();
  assert.equal(history.cents, f.total);
  assert.equal(history.id, attempt.requestId);
  // 服务器已核销，但历史响应尚未回到页面时，旧行不能再引导买家付款。
  const historyPath = '**/api/checkout/results?page=*';
  let confirmed = 0,
    release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const histories = async (route: Route) => {
    const receipt = await route.fetch();
    const entries = await receipt.json();
    const group = entries.items.filter((row: { payments: { id: string }[] }) =>
      row.payments.some((p) => p.id === attempt.requestId)
    );
    if (group.length === 2 && group.every((row: { state: string }) => row.state === 'paid')) {
      confirmed++;
      await hold;
    }
    await route.fulfill({ response: receipt });
  };
  await page.route(historyPath, histories);
  try {
    await f.pay(page, attempt);
    await expect.poll(() => confirmed).toBeGreaterThan(0);
    assert.equal(await resume.count(), 0, '已到账但历史记录尚未回传时重复显示续付');
    const refreshed = page.waitForResponse((r) => r.url().startsWith(`${origin}/api/checkout/results?page=`));
    release();
    assert.equal((await refreshed).status(), 200);
    await expect(resume).toHaveCount(0);
    await expect(
      page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: '商品支付结果' }) })
        .last()
        .getByRole('link', { name: '购买记录' })
    ).toHaveCount(2);
  } finally {
    release();
    await page.unroute(historyPath, histories);
  }
  await measure(load, '合并付款恢复');
  const [status] = await Promise.all([
    page.waitForResponse((r) => r.url().startsWith(`${origin}/api/checkout/cart-status?`)),
    page.goto(`${origin}/cart`),
  ]);
  assert.equal(status.status(), 200);
  const rows = await status.json();
  assert.equal(rows.items.length, 2);
  for (const row of rows.items) {
    assert.equal(row.state, 'paid');
    assert.ok(row.orderId);
    assert.equal(row.groupTotal, f.total);
    assert.ok(
      row.payments.some(
        (p: { id: string; state: string }) => p.id === attempt.requestId && p.state === 'applied'
      )
    );
  }
  assert.notEqual(rows.items[0].orderId, rows.items[1].orderId);
  await expect(page.locator('[data-cart]')).toContainText('购物车是空的');
  await expect(page.locator('[data-cart-sku]')).toHaveCount(0);
  await fit(page);
}
async function mixed(page: Page, origin: string, f: Fixture) {
  await page.goto(`${origin}/item/${f.mixed}`);
  await page.locator(`[data-payment-method="${f.method}"]`).click();
  const wallet = page.locator('input[data-wallet-part]');
  await expect(wallet).toHaveAttribute('data-wallet-part', '50');
  await wallet.check();
  await expect(page.locator('[data-price-summary]')).toContainText('5.80');
  await expect(page.locator('main button[type=submit]').last()).toContainText('5.80');
  const reserved = page.waitForResponse(
    (r) => r.url() === `${origin}/api/checkout` && r.request().method() === 'POST'
  );
  const tender = page.waitForResponse(
    (r) => r.url().endsWith('/payments') && r.request().method() === 'POST'
  );
  await page.locator('main button[type=submit]').last().click();
  const checkout = await reserved;
  assert.equal(checkout.status(), 200);
  const response = await tender;
  assert.equal(response.status(), 200);
  const attempt = (await response.json()) as Attempt;
  assert.equal(attempt.cents, '580');
  assert.equal(BigInt((await checkout.json()).expectedCents), 5000n + BigInt(attempt.cents));
  await f.cashier(page);
  await f.pay(page, attempt);
  const [overview] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/api/finance/overview`),
    page.goto(`${origin}/account`),
  ]);
  assert.equal((await overview.json()).wallet, '0');
  await page.goto(`${origin}/account/billing`);
  const [walletLines] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/api/finance/wallet`),
    page.locator('[data-tool=walletLines]').click(),
  ]);
  assert.equal(walletLines.status(), 200);
  await expect(page.locator('[data-panel=walletLines] article').first()).toBeVisible();
  const funds = await f.decline(attempt.requestId);
  await page.goto(`${origin}/account/orders`);
  await page.locator('main [data-tool=refunds]').click();
  const panel = page.locator('[data-panel=refunds]');
  await expect(panel).toContainText('原路退回失败');
  const accept = panel.getByRole('button', { name: /同意改退钱包/ });
  await accept.click();
  await expect(page.locator(dialog)).toContainText('5.80');
  await expect(confirm(page)).toHaveText('同意改退钱包');
  await expect(page.locator(dialog)).toContainText('原支付渠道不再退款');
  await capture(page, 'refund-consent');
  const initial = page.viewportSize();
  assert.ok(initial);
  try {
    await page.setViewportSize({ width: 320, height: 720 });
    await expect(confirm(page)).toBeInViewport();
    await expect
      .poll(() =>
        page.locator(dialog).evaluate((node) => {
          const box = node.getBoundingClientRect();
          return box.x >= 0 && box.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1;
        })
      )
      .toBe(true);
    await capture(page, 'refund-consent-mobile');
  } finally {
    await page.setViewportSize(initial);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator(dialog)).toHaveCount(0);
  await funds(false);
  await accept.click();
  const [agreed] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/api/refunds/${attempt.requestId}/wallet`),
    confirm(page).click(),
  ]);
  assert.equal(agreed.status(), 200);
  await expect(panel).toContainText('已退钱包');
  await expect(accept).toHaveCount(0);
  await funds(true);
  await fit(page);
}
async function languages(page: Page, origin: string) {
  await page.goto(origin);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 850 });
    for (const language of ['en', 'ja', 'ko', 'zh-TW', 'zh-CN']) {
      await page.getByTestId('header-locale-select').selectOption(language);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await fit(page);
    }
  }
  await page.setViewportSize({ width: 1440, height: 940 });
}
export async function tradeParity(origin: string, setup: Setup) {
  if (new URL(origin).hostname !== '127.0.0.1') throw new Error('只允许本地隔离交易');
  for (const kind of projects()) {
    await waitForMemory(`交易浏览器 ${kind}`);
    const f = await setup(kind);
    const browser = await launches[kind]();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
      page.setDefaultTimeout(15000);
      await page.route('**/*', (r) =>
        new URL(r.request().url()).origin === origin ? r.continue() : r.abort()
      );
      const { traffic, errors, started } = observe(page);
      console.log(kind, '游客支付、恢复和退款');
      // 先在冷上下文验证真实断载。跨店浏览会预热同一分块，WebKit 命中内存时不经过路由拦截。
      await checkoutFailure(page, origin, f.sku);
      if (kind === 'chromium') {
        const probe = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
        await probe.route('**/*', (r) =>
          new URL(r.request().url()).origin === origin ? r.continue() : r.abort()
        );
        await uncertainGuest(probe, origin, f);
      }
      await f.visitOtherShop?.(page);
      await guest(page, origin, f);
      console.log(kind, '会话错误恢复');
      await identity(page, origin, f);
      await page.goto('about:blank');
      traffic.length = 0;
      started.length = 0;
      const ms = await pricing(page, origin, f);
      await expect.poll(() => started.filter((p) => p === '/api/guest/view').length).toBe(1);
      const reads = [...started];
      console.log(kind, '详情读取', reads.map((p) => p.replace(/[0-9a-f-]{36}/g, '*')).join(' '));
      assert.ok(reads.filter((p) => p === '/api/auth/me').length === 1);
      assert.ok(!reads.includes('/api/store'));
      assert.ok(!reads.includes('/api/checkout/methods'));
      assert.ok(reads.filter((p) => p === '/api/store/catalog').length === 1);
      const times = traffic.map((r) => r.at).sort((a, b) => a - b);
      console.log(
        kind,
        '详情页可操作毫秒',
        ms,
        '请求数',
        reads.length,
        '响应字节',
        traffic.reduce((n, r) => n + r.bytes, 0),
        'P95毫秒',
        times[Math.ceil(times.length * 0.95) - 1]
      );
      await capture(page, 'member-quote');
      await delayedCoupon(page, origin, f);
      console.log(kind, '合并支付和历史恢复');
      await combined(page, origin, f);
      console.log(kind, '混合支付');
      await mixed(page, origin, f);
      await languages(page, origin);
      await page.route('**/api/auth/me', (r) => r.fulfill({ status: 401, json: { code: 'UNAUTHORIZED' } }));
      await page.goto(origin);
      await expect(page.getByRole('button', { name: /登录.*注册/ }).first()).toBeVisible();
      assert.equal(await page.evaluate(() => sessionStorage.getItem('accthub.store.session')), null);
      assert.deepEqual(errors, []);
      console.log(kind, '访客、身份、延迟公告比价、合并支付恢复与核销通过');
    } finally {
      await browser.close();
    }
  }
}
