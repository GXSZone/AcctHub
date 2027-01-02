import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { chromium, expect, webkit } from '@playwright/test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../apps/api/app.ts';
import { installWeb } from '../apps/api/web.ts';
import { classicSupply } from './classic-supply.ts';
import { waitForMemory } from './temporary-postgres.ts';

if (
  !process.env.ACCT_TEST_URL?.startsWith('postgres://accthub_runtime:') ||
  new URL(process.env.ACCT_TEST_URL).hostname !== '127.0.0.1'
)
  throw new Error('只允许临时本地数据库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 3 });
const app = createApp(drizzle(client));
installWeb(app);
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
try {
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  // 用自部署的真实静态入口检查缓存边界，缺少的资源不能回退成 HTML。
  const home = await fetch(origin);
  assert.equal(home.headers.get('cache-control'), 'no-store');
  const html = await home.text();
  assert.match(html, /<script type="module" fetchpriority="high"/);
  assert.match(
    html,
    /<link rel="modulepreload" fetchpriority="high" crossorigin href="\/assets\/react-runtime-/
  );
  assert.doesNotMatch(html, /fonts\.(googleapis|gstatic)\.com|theme-preload\.js/);
  const style = html.match(/href="(\/assets\/[\w.-]+\.css)"/)?.[1];
  assert.ok(style);
  const sheet = await fetch(origin + style);
  assert.match(sheet.headers.get('cache-control') ?? '', /immutable/);
  const font = (await sheet.text()).match(/\/assets\/notosanssc-home-[\w-]+\.woff2/)?.[0];
  assert.ok(font);
  const asset = await fetch(origin + font);
  assert.equal(asset.headers.get('content-type'), 'font/woff2');
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(Buffer.from(await asset.arrayBuffer()).toString('ascii', 0, 4), 'wOF2');
  const missing = await fetch(`${origin}/assets/missing-deadbeef.woff2`, {
    headers: { accept: 'text/html' },
  });
  assert.equal(missing.status, 404);
  assert.doesNotMatch(missing.headers.get('cache-control') ?? '', /immutable/);
  assert.match(await (await fetch(`${origin}/fonts-OFL.txt`)).text(), /SIL OPEN FONT LICENSE/);
  const path = '/api/setup/initialize';
  const submit = () =>
    fetch(origin + path, {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: '{}',
    });
  assert.equal((await submit()).status, 403);
  process.env.STORE_SETUP_SECRET = randomBytes(32).toString('hex');
  await waitForMemory('正式版安装浏览器');
  const password = randomBytes(24).toString('hex');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on('dialog', (dialog) => {
      errors.push(dialog.type());
      void dialog.dismiss();
    });
    page.on('pageerror', (e) => errors.push(e.name));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    page.on('response', (res) => {
      const url = new URL(res.url());
      if (res.status() >= 400 && url.pathname.startsWith('/api/'))
        errors.push(`${res.status()} ${url.pathname}`);
    });
    await page.goto(`${origin}/setup`);
    await expect(page.locator('#setup-email')).toBeVisible();
    await page.fill('#setup-secret', process.env.STORE_SETUP_SECRET);
    await page.fill('#setup-email', 'owner@example.invalid');
    await page.fill('#setup-password', password);
    await page.fill('#setup-brand', '蓝山数字商店');
    const installed = page.waitForResponse((r) => r.url() === origin + path);
    await page.locator('form:has(#setup-email) button[type=submit]').click();
    assert.equal((await installed).status(), 200);
    await page.waitForURL(`${origin}/admin`);
    await expect(page.locator('aside [data-tab]:visible')).toHaveCount(14);
    // 聚焦只预取面板代码。未激活前不能读取经营数据。
    const desk = page.locator('[data-tool="desk"]');
    const deskScript = page.waitForResponse('**/assets/Desk-*.js');
    let summaries = 0;
    page.on('request', (r) => {
      if (r.url().endsWith('/api/manage/desk/summary')) summaries++;
    });
    await desk.focus();
    assert.equal((await deskScript).status(), 200);
    assert.equal(summaries, 0);
    await expect(desk).toHaveAttribute('aria-pressed', 'false');
    const summary = page.waitForResponse((r) => r.url().endsWith('/api/manage/desk/summary'));
    await desk.press('Enter');
    assert.equal((await summary).status(), 200);
    assert.equal(summaries, 1);
    await expect(page.locator('[data-panel="desk"]')).toBeVisible();
    await page.locator('[data-tool="desk"]').click();
    await classicSupply(page);
    for (const [area, tools] of [
      ['marketing', ['promotions', 'rewards']],
      ['agents', ['relations', 'levels']],
      ['finance', ['reversal']],
      ['settings', ['rotation']],
    ] as const) {
      await page.locator(`aside [data-tab="${area}"]:visible`).click();
      for (const tool of tools) {
        const trigger = page.locator(`main [data-tool="${tool}"]`);
        const panel = page.locator(`main [data-panel="${tool}"]`);
        const reversals = () => page.waitForResponse((r) => r.url() === `${origin}/api/finance/reversals`);
        const [initial] = await Promise.all([tool === 'reversal' ? reversals() : undefined, trigger.click()]);
        await expect(panel).toBeVisible();
        await expect(panel.locator('h2, summary').first()).toBeVisible();
        if (tool === 'reversal') {
          assert.ok(initial);
          assert.equal(initial.status(), 200);
          assert.deepEqual(await initial.json(), []);
          await expect(panel.getByRole('heading', { name: '已领取订单例外退款' })).toBeVisible();
          await expect(panel.getByText('暂无记录', { exact: true })).toBeVisible();
          const input = panel.getByRole('textbox', { name: /订单编号/ });
          const search = panel.getByRole('button', { name: '查询', exact: true });
          await input.fill('invalid');
          await search.click();
          await expect(input).toHaveAttribute('aria-invalid', 'true');
          await expect(panel.getByRole('alert')).toHaveText('请检查输入信息');
          await input.clear();
          const [again] = await Promise.all([reversals(), search.click()]);
          assert.equal(again.status(), 200);
          assert.deepEqual(await again.json(), []);
          await expect(search).toBeEnabled();
        }
        if (tool === 'rotation') {
          const paths = ['manage/card-keys', 'manage/mfa-keys', 'manage/mail-keys'];
          for (const [index, segment] of paths.entries()) {
            const [r] = await Promise.all([
              page.waitForResponse((res) => res.url() === `${origin}/api/${segment}`),
              panel.locator('summary').nth(index).click(),
            ]);
            assert.equal(r.status(), 200);
          }
        }
        await expect(panel.getByRole('alert')).toHaveCount(0);
        await expect.poll(() => panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await trigger.click();
      }
    }
    console.log('正式版特惠、推广、归属、等级、冲正与三类密钥面板验证通过');
    assert.equal((await submit()).status, 403);
    await page.goto(origin);
    await expect(page.locator('header')).toContainText('蓝山数字商店');
    await page.locator('[aria-controls="acct-header-account-menu"]').first().click();
    await page.locator('#acct-header-account-menu button:has(.lucide-log-out)').click();
    await page
      .getByRole('button', { name: /登录.*注册/ })
      .first()
      .click();
    await expect(page.locator('dialog[open]')).toBeVisible();
    await expect(page.locator('#demo-member,#demo-admin,#demo-agent,.demo-banner')).toHaveCount(0);
    for (const width of [1440, 1280, 1024, 768, 640, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const fits = await page.evaluate(() => {
        const root = document.documentElement;
        const nav = document.querySelector('.classic-mast > nav');
        return (
          root.scrollWidth <= root.clientWidth + 1 &&
          (!nav?.clientWidth || nav.scrollWidth <= nav.clientWidth + 1)
        );
      });
      assert.ok(fits, `登录界面溢出 ${width}px`);
    }
    assert.deepEqual(errors, []);
    for (const name of ['AuthModal', 'HelpCenterPage']) {
      const isolated = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
      try {
        const target = `**/${name}-*.js`;
        await isolated.route(target, (route) => route.abort());
        await isolated.goto(origin);
        const login = isolated.getByRole('button', { name: /登录.*注册/ }).first();
        if (name === 'AuthModal') await login.click();
        else await isolated.locator('header a[href="/help"]:visible').first().click();
        const warning = isolated.getByRole('alert').filter({ hasText: '部分内容无法加载' });
        await expect(warning).toBeVisible();
        await expect(login).toBeVisible();
        await isolated.unroute(target);
        if (name === 'AuthModal') {
          await warning.getByText('关闭').click();
          await expect(warning).toHaveCount(0);
        } else {
          await warning.getByText('重新加载').click();
          await expect(warning).toHaveCount(0);
          await expect(login).toBeVisible();
        }
      } finally {
        await isolated.close();
      }
    }
    console.log('正式版空库安装、管理员工作台、重复初始化拒绝、品牌和登录入口验证通过');
  } finally {
    await browser.close();
  }
  if (existsSync(webkit.executablePath()) || process.env.PLAYWRIGHT_PROJECTS?.split(',').includes('webkit')) {
    await waitForMemory('正式版 WebKit');
    const engine = await webkit.launch();
    try {
      for (const width of [1024, 390, 1440, 1280]) {
        const page = await engine.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN' });
        try {
          page.setDefaultTimeout(15000);
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(e.name));
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const chunk = '**/AdminTicketsPanel-*.js';
          await page.route('**/*', (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
          );
          await page.goto(origin);
          const login = page.getByRole('button', { name: /登录.*注册/ }).first();
          const modal = page.locator('dialog[open][aria-labelledby="auth-dialog-title"]');
          for (const key of ['Escape', 'click']) {
            await login.focus();
            await login.press('Enter');
            await expect(modal).toHaveAccessibleName(/蓝山数字商店/);
            await expect(modal).toHaveAccessibleDescription(/\S/);
            if (key === 'Escape') await page.keyboard.press(key);
            else await modal.getByRole('button', { name: '关闭弹窗' }).click();
            await expect(login).toBeFocused();
          }
          await login.click();
          await modal.locator('#auth-email').fill('owner@example.invalid');
          await modal.locator('#auth-password').fill(password);
          await modal.locator('button[type=submit]').click();
          await expect(page.locator('[aria-controls="acct-header-account-menu"]').first()).toBeVisible();
          await page.goto(`${origin}/admin`);
          const toggle = page.getByRole('button', { name: '打开后台导航' });
          await expect(page.locator('h1[aria-live]')).toBeVisible();
          const select = async (name: string) => {
            // 窗口没有缩放时，异步内容和滚动条变化不能切换导航模式。
            const mobile = width === 390;
            await expect(toggle).toBeVisible({ visible: mobile });
            if (mobile) {
              await toggle.click();
              await expect(page.getByRole('dialog', { name: '运营总控导航' })).toBeVisible();
            }
            const scope = mobile ? 'dialog[open]' : 'aside';
            const button = page.locator(`${scope} [data-tab="${name}"]:visible`);
            const label = await button.locator('span.truncate').textContent();
            assert.ok(label);
            await button.click();
            if (mobile) await expect(page.locator('dialog.acct-mobile-drawer[open]')).toHaveCount(0);
            else await expect(button).toHaveAttribute('aria-current', 'page');
            await expect(page.locator('h1[aria-live]')).toHaveText(label);
          };
          let held = false;
          await page.route(chunk, async (route) => {
            held = true;
            await gate;
            await route.continue();
          });
          try {
            await select('tickets');
            await expect.poll(() => held).toBe(true);
            await select('finance');
            await select('tickets');
          } finally {
            release();
          }
          await expect(
            page.getByRole('heading', { name: '全站售后工单总控中心', exact: true })
          ).toBeVisible();
          assert.deepEqual(errors, []);
          console.log('正式版 WebKit 登录、焦点返回、工单延迟加载与切换通过', width);
        } finally {
          await page.close();
        }
      }
    } finally {
      await engine.close();
    }
  }
} finally {
  server.close();
  await client.end();
}
