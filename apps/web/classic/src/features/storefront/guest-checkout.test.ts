import { afterEach, expect, it, vi } from 'vitest';
import { inspectPayment, resumeCheckout } from '../../api/direct-payment';
import { guestCheckout, guestReceipts, saveGuestReceipt } from '../../api/guest-checkout';
import { chainProof } from '../../api/recharge.api';

vi.mock('../../api/platform', () => ({ shop: async () => 'main' }));
vi.mock('../../api/orders.api', () => ({
  session: () => {
    throw new Error('游客不能读取会员会话');
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
});
function browser() {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  return () => JSON.stringify([...storage.values()].map((v) => JSON.parse(v)));
}
const input = () => ({
  secret: crypto.randomUUID(),
  command: {
    sku: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    expectedCents: '1200',
    coupon: 'OFFER',
    form: { revision: 1, values: ['备注原文'] },
  },
  method: 'stripe',
  email: 'Guest@example.org',
  password: 'test-only-guest-passphrase',
});

it('游客收银不使用会员会话，不将查单口令、表单答案或渠道地址写入浏览器', async () => {
  const read = browser();
  const params = input();
  const { secret, command } = params;
  const paymentId = crypto.randomUUID(),
    receiptId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 600000).toISOString();
  const hold = {
    ...command,
    title: '商品',
    kind: 'license',
    discount: '100',
    promoCents: null,
    retail: null,
    expiresAt,
    secondsLeft: 600,
    instant: false,
    warrantyDays: 0,
  };
  const intent = {
    id: paymentId,
    provider: 'stripe',
    method: '',
    checkoutId: command.requestId,
    cents: '1200',
    expires: expiresAt,
    paidAt: null,
    orderId: null,
    state: 'pending',
    checkout: 'pending',
  };
  const request = { requestId: paymentId, cents: '1200' };
  const provider = { id: receiptId, url: 'https://checkout.stripe.com/example' };
  const responses: unknown[] = [
    { token: secret },
    hold,
    request,
    provider,
    hold,
    { items: [{ id: command.requestId, payments: [{ ...intent, head: command.requestId, total: '1200' }] }] },
    provider,
    intent,
    { state: 'pending' },
    intent,
    { ok: true },
  ];
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (path: string, opts: RequestInit) => {
    const token = new Headers(opts.headers).get('Authorization');
    calls.push(`${opts.method ?? 'GET'} ${path}`);
    if (path === '/api/guest/start') {
      expect(token).toBeNull();
      expect(JSON.parse(String(opts.body))).toEqual({
        email: 'guest@example.org',
        password: params.password,
        secret,
        sku: command.sku,
        slug: 'main',
      });
    } else expect(token).toBe(`Bearer ${secret}`);
    if (path === '/api/checkout' && opts.method === 'POST') {
      expect(guestReceipts()[0]?.token).toBe(secret);
      expect(JSON.parse(String(opts.body))).toEqual(command);
    }
    return Response.json(responses.shift());
  });
  await guestCheckout(params);
  expect(guestReceipts()[0]?.payment_intent?.receiptId).toBe(receiptId);
  for (const sensitive of [params.password, command.form.values[0], provider.url])
    expect(read()).not.toContain(sensitive);
  const reopened = await resumeCheckout(secret, command.requestId);
  expect(reopened?.payment_intent.intent_no).toBe(paymentId);
  expect(calls.filter((path) => path === 'POST /api/checkout')).toHaveLength(1);
  await inspectPayment(secret, paymentId, receiptId);
  await chainProof(receiptId, '01'.repeat(32), secret);
  expect(calls).toContain(`POST /api/topups/${receiptId}/check`);
  expect(calls.at(-1)).toBe('POST /api/usdt/proof');
  expect(responses).toEqual([]);
});

it('游客不能使用余额，凭据错配或存储受限时不得发起支付', async () => {
  browser();
  const params = input();
  const send = vi.fn(async () => Response.json({ token: crypto.randomUUID() }));
  vi.stubGlobal('fetch', send);
  await expect(guestCheckout({ ...params, method: 'balance' })).rejects.toThrow('FORBIDDEN');
  expect(send).not.toHaveBeenCalled();
  await expect(guestCheckout(params)).rejects.toThrow('CONFLICT');
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {
      throw new Error('disabled');
    },
  });
  send.mockResolvedValue(Response.json({ token: params.secret }));
  await expect(guestCheckout(params)).rejects.toThrow('STORAGE');
  expect(send).toHaveBeenCalledTimes(1);
});

it('逐笔保留超过 30 笔的查单记录，忽略本地篡改的支付链接', () => {
  const read = browser();
  const entries = Array.from({ length: 31 }, () => ({
    slug: 'main',
    sku: crypto.randomUUID(),
    email: 'guest@example.org',
    token: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
  }));
  for (const entry of entries) saveGuestReceipt(entry);
  saveGuestReceipt(entries[2]);
  const rows = guestReceipts();
  expect(rows).toHaveLength(31);
  expect(rows[0].token).toBe(entries[2].token);
  expect(rows.some((r) => r.token === entries[0].token)).toBe(true);
  const injected = JSON.parse(read()) as Array<Record<string, unknown>>;
  injected[0].payment_intent = { pay_url: 'https://example.org/' };
  localStorage.setItem(localStorage.key(0) ?? '', JSON.stringify(injected[0]));
  expect(guestReceipts().length).toBe(31);
  expect(guestReceipts()[0].payment_intent).toBeUndefined();
});

it('游客购物车按店铺分组，十笔恢复只读一个响应，缺少有效查单凭据时保留原记录', async () => {
  browser();
  const { cartStatus } = await import('../../api/cart');
  const rows = Array.from({ length: 10 }, () => ({
    sku: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
  }));
  for (const row of rows)
    saveGuestReceipt({ ...row, slug: 'main', token: crypto.randomUUID(), email: 'user@example.invalid' });
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    calls.push(url);
    expect(options.method).toBe('POST');
    const { entries, slug } = JSON.parse(String(options.body));
    expect(entries.length).toBe(10);
    expect(slug).toBe('main');
    return Response.json({ items: [] });
  });
  const states = await cartStatus(false, 'main', rows, new AbortController().signal);
  expect(calls).toEqual(['/api/guest/cart-status']);
  expect([...states.values()].map((s) => s.state)).toEqual(Array(10).fill('unknown'));
  await cartStatus(false, 'other', rows, new AbortController().signal);
  expect(calls).toHaveLength(1);
});

it.each(['SOLD_OUT', 'PRICE_CHANGED', 'INSUFFICIENT', 'BELOW_COST', 'INTERNAL'])(
  '建单失败时按是否明确拒绝保留查单凭据 %s',
  async (code) => {
    browser();
    const params = input();
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ token: params.secret }))
      .mockResolvedValueOnce(Response.json({ code }, { status: code === 'INTERNAL' ? 503 : 409 }));
    vi.stubGlobal('fetch', send);
    await expect(guestCheckout(params)).rejects.toThrow(code);
    expect(send).toHaveBeenCalledTimes(2);
    expect(guestReceipts()).toHaveLength(code === 'INTERNAL' ? 1 : 0);
  }
);

it('同一请求的结果未知时只保留原凭据，不重复建单', async () => {
  browser();
  const params = input();
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ token: params.secret }))
    .mockResolvedValueOnce(Response.json({ code: 'INTERNAL' }, { status: 503 }));
  vi.stubGlobal('fetch', send);
  await expect(guestCheckout(params)).rejects.toThrow('INTERNAL');
  await expect(guestCheckout(params)).rejects.toThrow('CONFLICT');
  expect(send).toHaveBeenCalledTimes(2);
  expect(guestReceipts()[0]?.requestId).toBe(params.command.requestId);
});
it('游客身份限流发生在建单前，不产生空查单记录', async () => {
  browser();
  const send = vi.fn().mockResolvedValue(Response.json({ code: 'RATE_LIMITED' }, { status: 429 }));
  vi.stubGlobal('fetch', send);
  await expect(guestCheckout(input())).rejects.toThrow('RATE_LIMITED');
  expect(guestReceipts()).toHaveLength(0);
  expect(send).toHaveBeenCalledTimes(1);
});
