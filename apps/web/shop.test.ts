import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});
it('硬导航开始后不再由旧响应发起后续请求，返回缓存页允许新的读取', async () => {
  const tab = new EventTarget();
  vi.stubGlobal('window', tab);
  const load = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', load);
  const { api } = await import('./shop');
  const fetchPage = () => api(z.object({ ok: z.literal(true) }), '', '/site');
  await fetchPage();
  tab.dispatchEvent(new Event('beforeunload'));
  await expect(fetchPage()).rejects.toMatchObject({ name: 'AbortError' });
  expect(load).toHaveBeenCalledTimes(1);
  tab.dispatchEvent(new Event('pagehide'));
  await expect(fetchPage()).rejects.toMatchObject({ name: 'AbortError' });
  tab.dispatchEvent(new Event('pageshow'));
  await expect(fetchPage()).resolves.toEqual({ ok: true });
  expect(load).toHaveBeenCalledTimes(2);
  tab.dispatchEvent(new Event('beforeunload'));
  await expect(api(z.unknown(), '', '/checkout', { method: 'POST' })).rejects.toMatchObject({
    name: 'AbortError',
  });
  tab.dispatchEvent(new Event('keydown'));
  await expect(fetchPage()).resolves.toEqual({ ok: true });
  const controller = new AbortController();
  controller.abort();
  await expect(api(z.unknown(), '', '/site', { signal: controller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(load).toHaveBeenCalledTimes(3);
});
