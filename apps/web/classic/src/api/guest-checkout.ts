import { z } from 'zod';
import { type BuyCommand, command } from '../../../../../packages/contracts/store';
import { api, OrderRejected } from '../../../shop';
import { host } from '../host';
import type { PaymentIntentInfo } from '../types';
import { startCheckout } from './direct-payment';
import type { CheckoutResult } from './orders.api';
import { shop } from './platform';

const credential = z.union([z.uuid(), z.string().regex(/^[a-f0-9]{64}$/)]);
const receipt = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  email: z.email().max(254),
  token: credential,
  sku: z.uuid(),
  requestId: z.uuid().optional(),
});
export type GuestReceipt = z.infer<typeof receipt> & { payment_intent?: PaymentIntentInfo };
export const receiptPrefix = () => `accthub.guest.receipt.${host.receiptScope?.() ?? ''}`;
const stored = receipt.extend({ saved: z.number().finite() });
// 只在本次页面跳转中传递渠道返回值。刷新后根据结算编号重新向服务端取支付信息。
const livePayments = new Map<string, PaymentIntentInfo>();

// 每个请求单独写入，避免两个标签页同时覆盖整份查单记录。密钥不进入键名。
const receiptKey = (slug: string, id: string) => `${receiptPrefix()}${slug}.${id}`;
let lastSaved = 0;
export function guestReceiptFor(slug: string | null | undefined, id: string | undefined, sku: string) {
  if (!slug || !id) return;
  try {
    const row = stored.parse(JSON.parse(localStorage.getItem(receiptKey(slug, id)) ?? 'null'));
    if (row.slug === slug && row.requestId === id && row.sku === sku) return row;
  } catch {
    return;
  }
}
function records(slug?: string) {
  const entries = [];
  const prefix = slug ? `${receiptPrefix()}${slug}.` : receiptPrefix();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    try {
      const parsed = stored.safeParse(JSON.parse(localStorage.getItem(key) ?? 'null'));
      if (parsed.success && (!slug || parsed.data.slug === slug)) entries.push({ key, row: parsed.data });
    } catch {
      /* 单条损坏不影响其他订单 */
    }
  }
  return entries.sort((a, b) => b.row.saved - a.row.saved);
}
export function guestReceipts(slug?: string): GuestReceipt[] {
  try {
    return records(slug).map(({ row }) => {
      const current = livePayments.get(row.token);
      return {
        ...receipt.parse(row),
        payment_intent: current?.biz_ref === row.requestId ? current : undefined,
      };
    });
  } catch {
    return [];
  }
}
export function saveGuestReceipt(input: GuestReceipt) {
  const entry = receipt.parse(input);
  try {
    const key = entry.requestId
      ? receiptKey(entry.slug, entry.requestId)
      : (records().find(({ row }) => row.token === entry.token)?.key ??
        receiptPrefix() + crypto.randomUUID());
    lastSaved = Math.max(Date.now(), lastSaved + 1);
    const value = JSON.stringify({
      ...entry,
      saved: lastSaved,
    });
    localStorage.setItem(key, value);
    if (localStorage.getItem(key) !== value) throw new Error('STORAGE');
  } catch {
    throw new Error('STORAGE');
  }
  if (input.payment_intent) livePayments.set(entry.token, input.payment_intent);
}

export function guestPayment(token: string, command: BuyCommand, method: string): Promise<CheckoutResult> {
  return startCheckout(token, command, method);
}

export async function guestCheckout(input: {
  command: BuyCommand;
  method: string;
  secret: string;
  email: string;
  password?: string;
  onSubmit?: () => void;
}) {
  if (input.method === 'balance') throw new Error('FORBIDDEN');
  const buy = command.parse(input.command);
  const slug = await shop();
  const draft = receipt.parse({
    slug,
    sku: buy.sku,
    token: input.secret,
    email: input.email.trim().toLowerCase(),
    requestId: buy.requestId,
  });
  const key = receiptKey(slug, buy.requestId);
  // 在创建身份前验证浏览器确实能保存该笔记录。探针没有凭据，也不会被查单页识别。
  try {
    const probe = `accthub.probe.${crypto.randomUUID()}`;
    try {
      const value = '0'.repeat(JSON.stringify(draft).length + 64);
      localStorage.setItem(probe, value);
      if (localStorage.getItem(probe) !== value) throw new Error('STORAGE');
    } finally {
      localStorage.removeItem(probe);
    }
  } catch {
    throw new Error('STORAGE');
  }
  if (localStorage.getItem(key) !== null) throw new Error('CONFLICT');
  const { token } = await api(z.object({ token: credential }), '', '/guest/start', {
    method: 'POST',
    body: JSON.stringify({
      slug,
      sku: draft.sku,
      email: draft.email,
      password: input.password || undefined,
      secret: draft.token,
    }),
  });
  if (z.uuid().safeParse(token).success && token !== draft.token) throw new Error('CONFLICT');
  if (key !== receiptKey(slug, buy.requestId)) throw new Error('STALE');
  const entry = { ...draft, token };
  // 必须先确认单笔凭据已落盘，再发起可能产生资金变动的操作。
  saveGuestReceipt(entry);
  try {
    input.onSubmit?.();
    const result = await guestPayment(token, buy, input.method);
    if (result.payment_intent) livePayments.set(token, result.payment_intent);
    return entry;
  } catch (error) {
    if (error instanceof OrderRejected && guestReceiptFor(slug, buy.requestId, buy.sku)?.token === token)
      localStorage.removeItem(key);
    throw error;
  }
}

export function forgetGuestReceipt(token: string) {
  for (const { key, row } of records()) if (row.token === token) localStorage.removeItem(key);
  livePayments.delete(token);
}
