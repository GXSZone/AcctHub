import { z } from 'zod';
export const ok = z.object({ ok: z.literal(true) });
const errors = [
  'STORAGE',
  'BELOW_COST',
  'SOLD_OUT',
  'REQUEST_CHANGED',
  'PRICE_CHANGED',
  'FEE_UNAVAILABLE',
  'ORDER_FINAL',
  'INSUFFICIENT',
  'UNAUTHORIZED',
  'INVALID',
  'CONFLICT',
  'UNAVAILABLE',
  'STALE',
  'PAUSED',
  'DUPLICATE',
  'NOT_FOUND',
  'FULFILLMENT_LIMIT',
  'REVIEW_REQUIRED',
  'RATE_LIMITED',
  'FORBIDDEN',
] as const;
type Issue = (typeof errors)[number] | 'INTERNAL';

let requestHeaders: ((path: string) => Record<string, string>) | undefined;
export function installRequestHeaders(provider: (path: string) => Record<string, string>) {
  requestHeaders = provider;
}

// 半小时内同一标签页只传随机访问编号和来源分类，不传入站网址。
function visitHeaders(): Record<string, string> {
  try {
    if (navigator.doNotTrack === '1') return {};
    const key = 'accthub.visit';
    const [id, expiry, source] = (sessionStorage.getItem(key) ?? '').split('|');
    if (id && Number(expiry) > Date.now()) return { 'X-Visit': id, 'X-Visit-Source': source };
    const params = new URLSearchParams(location.search);
    const host = document.referrer ? new URL(document.referrer).hostname : '';
    const channel =
      params.has('utm_campaign') || params.has('utm_source')
        ? 'campaign'
        : !host || host === location.hostname
          ? 'direct'
          : /(^|\.)(google|bing|baidu|duckduckgo)\./.test(host)
            ? 'search'
            : /(^|\.)(x|facebook|instagram|reddit|t)\.(com|me)$/.test(host)
              ? 'social'
              : 'referral';
    const next = crypto.randomUUID();
    sessionStorage.setItem(key, [next, Date.now() + 1800000, channel].join('|'));
    return { 'X-Visit': next, 'X-Visit-Source': channel };
  } catch {
    return {};
  }
}
// WebKit 会在 pagehide 前取消请求。阻止旧文档的后续回调在卸载期间再发单或查询。
// 不主动终止已提交的交易。后退缓存恢复或用户取消了离开时，允许新的操作。
let leaving = false;
if (typeof window !== 'undefined' && window.addEventListener) {
  const resume = () => {
    leaving = false;
  };
  const leave = () => {
    leaving = true;
  };
  window.addEventListener('beforeunload', leave);
  window.addEventListener('pagehide', leave);
  window.addEventListener('pageshow', resume);
  window.addEventListener('pointerdown', resume, true);
  window.addEventListener('keydown', resume, true);
}

// 仅标记建单前明确拒绝。支付渠道错误、冲突、超时和无法解析的响应必须按原请求查单。
export class OrderRejected extends Error {}
export async function api<T>(
  schema: z.ZodType<T>,
  session: string,
  path: string,
  init?: RequestInit
): Promise<T> {
  if (leaving || init?.signal?.aborted) throw new DOMException('页面已离开或操作已取消', 'AbortError');
  try {
    const attribution = visitHeaders();
    const context = requestHeaders?.(path)['X-Store-Context'];
    const response = await fetch(`/api${path}`, {
      cache: 'no-store',
      headers: {
        ...(init?.method === 'POST' ? attribution : {}),
        ...(context ? { 'X-Store-Context': context } : {}),
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]),
    });
    const result = await response.json();
    if (!response.ok) {
      const { code } = z.object({ code: z.string() }).parse(result);
      if (response.status >= 500) throw new Error('INTERNAL');
      if (
        init?.method === 'POST' &&
        ['/checkout', '/orders', '/guest/start'].includes(path) &&
        [400, 403, 409].includes(response.status) &&
        [
          'SOLD_OUT',
          'PRICE_CHANGED',
          'BELOW_COST',
          'PAUSED',
          'INSUFFICIENT',
          'INVALID',
          'FORBIDDEN',
          'FEE_UNAVAILABLE',
        ].includes(code)
      )
        throw new OrderRejected(code);
      throw new Error(code);
    }
    return schema.parse(result);
  } catch (error) {
    if (error instanceof RangeError) throw new Error('INVALID');
    if (error instanceof Error && errors.some((code) => code === error.message)) throw error;
    throw new Error('INTERNAL');
  }
}

export const issue = (error: Error): Issue => errors.find((code) => code === error.message) ?? 'INTERNAL';

export async function download(session: string, id: string, requestId: string, digest: string) {
  const response = await fetch(`/api/assets/${encodeURIComponent(id)}/download`, {
    method: 'POST',
    cache: 'no-store',
    headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, digest }),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    const problem = z.object({ code: z.string() }).safeParse(await response.json().catch(() => null));
    throw new Error(problem.success ? problem.data.code : 'INTERNAL');
  }
  if (response.headers.get('Content-Type') !== 'application/octet-stream') throw new Error('INTERNAL');
  return response.blob();
}
