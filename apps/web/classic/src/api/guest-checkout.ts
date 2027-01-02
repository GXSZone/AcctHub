import { z } from 'zod';
import { type BuyCommand, command } from '../../../../../packages/contracts/store';
import { api, OrderRejected } from '../../../shop';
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
export const receiptPrefix = 'accthub.guest.receipt.';
const stored = receipt.extend({ saved: z.number().finite() });
// 只在本次页面跳转中传递渠道返回值。刷新后根据结算编号重新向服务端取支付信息。
const livePayments = new Map<string, PaymentIntentInfo>();

// 每个请求单独写入，避免两个标签页同时覆盖整份查单记录。密钥不进入键名。
function records() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(receiptPrefix)) continue;
    try {
      const parsed = stored.safeParse(JSON.parse(localStorage.getItem(key) ?? 'null'));
      if (parsed.success) entries.push({ key, row: parsed.data });
    } catch {
      /* 单条损坏不影响其他订单 */
    }
  }
  return entries.sort((a, b) => b.row.saved - a.row.saved);
}
export function guestReceipts(): GuestReceipt[] {
  try {
    return records().map(({ row }) => {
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
    const existing = records();
    const key = entry.requestId
      ? `${receiptPrefix}${entry.slug}.${entry.requestId}`
      : (existing.find(({ row }) => row.token === entry.token)?.key ?? receiptPrefix + crypto.randomUUID());
    const value = JSON.stringify({
      ...entry,
      saved: Math.max(Date.now(), (existing[0]?.row.saved ?? 0) + 1),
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
  const entry = { ...draft, token };
  // 必须先确认单笔凭据已落盘，再发起可能产生资金变动的操作。
  saveGuestReceipt(entry);
  try {
    const result = await guestPayment(token, buy, input.method);
    if (result.payment_intent) livePayments.set(token, result.payment_intent);
    return entry;
  } catch (error) {
    if (error instanceof OrderRejected) forgetGuestReceipt(token);
    throw error;
  }
}

export function forgetGuestReceipt(token: string) {
  for (const { key, row } of records()) if (row.token === token) localStorage.removeItem(key);
  livePayments.delete(token);
}
