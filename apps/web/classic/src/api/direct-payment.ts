import { z } from 'zod';
import {
  type CheckoutChannel,
  channelCode as channel,
  checkoutChannels,
  checkoutIds,
  collectorProviders,
  externalProviders,
  paymentRestriction,
} from '../../../../../packages/contracts/payment-policy';
import { type BuyCommand, checkout } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { paymentRequest } from '../../../tender';
import { host } from '../host';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import { currentReceipt, type Method, recharge } from './recharge.api';

export const methods = {
  stripe: 'Stripe',
  alipay: 'Alipay',
  epay_alipay: 'Epay · Alipay',
  epay_wxpay: 'Epay · WeChat Pay',
  usdt_trc20: 'USDT · TRC20',
  usdt_erc20: 'USDT · ERC20',
  usdt_bep20: 'USDT · BEP20',
} satisfies Record<CheckoutChannel, string>;
export const collectionMethods = checkoutIds
  .filter((id) => collectorProviders.some((p) => p === checkoutChannels[id].provider))
  .map((id) => ({ id, name: methods[id], enabled: 1 as const, description: '' }));
export function directMethods(ids: CheckoutChannel[]) {
  return ids.map((id) => ({ id, name: methods[id], enabled: 1, description: '' }));
}
const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
const source = z.enum(externalProviders);
function method(code: CheckoutChannel): Method {
  const route = checkoutChannels[code];
  switch (route.provider) {
    case 'stripe':
      return 'Stripe';
    case 'alipay':
      return 'Alipay';
    case 'epay':
      return 'Epay';
    case 'usdt':
      return route.method;
  }
}
function fromPayment(row: { provider: string; method: string }) {
  const code = checkoutIds.find((id) => {
    const route = checkoutChannels[id];
    return route.provider === row.provider && route.method === row.method;
  });
  if (!code) throw new Error('CONFLICT');
  return code;
}
export async function startCheckout(token: string, command: BuyCommand, name: string, wallet = '0') {
  const selected = channel.parse(host.checkout?.channel(name) ?? name);
  const external = String(BigInt(command.expectedCents) - BigInt(command.promoCents ?? 0) - BigInt(wallet));
  if (command.collector && wallet !== '0') throw new Error('FORBIDDEN');
  const reason = paymentRestriction(
    host.checkout?.protocol?.(name) ?? checkoutChannels[selected].provider,
    BigInt(external),
    { collector: command.collector ? collectorProviders : undefined }
  );
  if (reason) throw new Error(reason === 'merchant' ? 'FORBIDDEN' : 'INVALID');
  const held = await api(checkout, token, '/checkout', post(command));
  if (
    held.requestId !== command.requestId ||
    held.expectedCents !== command.expectedCents ||
    (held.promoCents ?? '0') !== (command.promoCents ?? '0') ||
    (held.collector ?? undefined) !== command.collector ||
    held.sku !== command.sku
  )
    throw new Error('CONFLICT');
  return payHeld(token, held, selected, name, external);
}

async function payHeld(
  token: string,
  held: z.infer<typeof checkout>,
  selected: z.infer<typeof channel>,
  methodName?: string,
  external = held.expectedCents,
  attempt?: string
) {
  if (
    paymentRestriction(checkoutChannels[selected].provider, BigInt(external), {
      collector: held.collector ? collectorProviders : undefined,
    })
  )
    throw new Error('CONFLICT');
  const { provider, method: variant } = checkoutChannels[selected];
  const network = method(selected);
  const request = attempt
    ? { requestId: attempt, cents: external }
    : await paymentRequest(token, { id: held.requestId, cents: external }, provider, variant || undefined);
  if (request.cents !== external) throw new Error('CONFLICT');
  const receipt: import('./recharge.api').Receipt = host.checkout
    ? { id: request.requestId, method: network, cents: request.cents, state: 'pending' }
    : await recharge(
        {
          ...request,
          method: network,
          channel: variant === 'wxpay' ? 'wxpay' : 'alipay',
        },
        token
      );
  host.checkout?.prepare(request.requestId, methodName, held.title);
  const amount = Number(request.cents) / 100;
  const intent: PaymentIntentInfo = {
    intent_no: request.requestId,
    biz_type: 'order',
    biz_ref: held.requestId,
    provider: selected,
    currency: receipt.chain ? 'USDT' : 'CNY',
    amount_cny: amount,
    pay_amount: receipt.chain ? Number(receipt.chain.units) / 10000 : amount,
    pay_url: receipt.url ?? '',
    qr_content: receipt.chain?.address ?? receipt.qr ?? '',
    form: receipt.form,
    expires_at: held.expiresAt.toISOString(),
    chainState: receipt.chain?.state,
    contract: receipt.chain?.contract,
    required: receipt.chain?.required,
    status: 'pending',
    ...(!host.checkout ? { receiptId: receipt.id } : {}),
  };
  const order: OrderRecord = {
    order_no: held.requestId,
    product_title: held.title,
    spec_name: '',
    quantity: 1,
    unit_price: Number(held.expectedCents) / 100,
    total_amount: Number(held.expectedCents) / 100,
    payment_method: selected,
    status: 'pending',
    contact_email: '',
    delivered_payload: '',
    created_at: '',
  };
  return { requires_payment: true, payment_intent: intent, order };
}
const payment = z.object({
  id: z.uuid(),
  checkoutId: z.uuid(),
  provider: source,
  method: z.string(),
  cents: z.string(),
  state: z.enum(['pending', 'applied', 'unallocated', 'closed']),
  checkout: z.enum(['pending', 'paid', 'expired', 'cancelled']),
  expires: z.string(),
  chainState: z.enum(['open', 'review', 'paid', 'rejected']).nullish(),
  paidAt: z.string().nullable(),
  orderId: z.uuid().nullable(),
});
export async function inspectPayment(
  token: string,
  id: string,
  receiptId?: string
): Promise<{ intent: PaymentIntentInfo; orderId: string | null }> {
  const path = `/checkout/intents/${z.uuid().parse(id)}`;
  const row = await api(payment, token, path);
  if (row.id !== id) throw new Error('CONFLICT');
  const selected = fromPayment(row);
  if (receiptId && row.state === 'pending' && row.checkout === 'pending' && row.provider !== 'usdt') {
    await currentReceipt(
      { method: method(selected), id: z.uuid().parse(receiptId), state: 'pending', cents: row.cents },
      true,
      undefined,
      token
    );
    return inspectPayment(token, id);
  }
  const amount = Number(row.cents) / 100;
  const intent: PaymentIntentInfo = {
    intent_no: row.id,
    biz_type: 'order',
    biz_ref: row.checkoutId,
    provider: selected,
    currency: 'CNY',
    amount_cny: amount,
    pay_amount: amount,
    pay_url: '',
    qr_content: '',
    expires_at: row.expires,
    chainState: row.chainState ?? undefined,
    paid_at: row.paidAt,
    status:
      row.state === 'closed'
        ? 'expired'
        : row.state !== 'pending'
          ? 'paid'
          : row.checkout === 'pending' && row.chainState !== 'rejected'
            ? 'pending'
            : 'expired',
    fulfill_status: row.state === 'applied' ? 'done' : row.state === 'unallocated' ? 'failed' : 'pending',
  };
  return { intent, orderId: row.orderId };
}

const paymentLine = payment
  .pick({ provider: true, method: true, state: true, cents: true, id: true })
  .extend({ head: z.uuid(), total: z.string().regex(/^[1-9]\d{0,7}$/) });
export async function resumeCheckout(token: string, id: string, attempt?: string) {
  const held = await api(checkout.nullable(), token, '/checkout');
  if (!held) return null;
  const results = await api(
    z.object({
      items: z.array(
        z.object({
          id: z.uuid(),
          cartHead: z.uuid().nullish(),
          payments: z.array(paymentLine),
        })
      ),
    }),
    token,
    `/checkout/results?id=${z.uuid().parse(id)}`
  );
  const row = results.items.find((r) => r.id === id);
  if (
    !row ||
    (row.cartHead ?? row.id) !== held.requestId ||
    row.payments.some((p) => p.state === 'applied' || p.state === 'unallocated')
  )
    return null;
  const candidate = row.payments.find((p) => p.state === 'pending' && (!attempt || p.id === attempt));
  if (!candidate || candidate.head !== held.requestId) return null;
  const due = BigInt(held.expectedCents) - BigInt(held.promoCents ?? '0');
  const external = BigInt(candidate.total);
  const mixed = due - BigInt(held.walletHeld ?? '0');
  if (
    row.cartHead
      ? external !== due
      : candidate.cents !== candidate.total || (external !== due && external !== mixed)
  )
    throw new Error('CONFLICT');
  const selected = fromPayment(candidate);
  // 恢复按原尝试和渠道总额打开收银台，子单分摊只用于对账与退款。
  return payHeld(token, held, selected, undefined, candidate.total, candidate.id);
}

export async function startCart(
  token: string,
  items: Pick<BuyCommand, 'sku' | 'expectedCents' | 'instant' | 'requestId'>[],
  name: string,
  collector?: string
) {
  const selected = channel.parse(host.checkout?.channel(name) ?? name);
  const held = await api(checkout, token, '/checkout/cart', post({ items, collector }));
  if (
    !items.some((i) => i.requestId === held.requestId) ||
    (held.collector ?? undefined) !== collector ||
    BigInt(held.expectedCents) !== items.reduce((s, i) => s + BigInt(i.expectedCents), 0n)
  )
    throw new Error('CONFLICT');
  return payHeld(token, held, selected, name);
}
const entry = z.object({
  sku: z.uuid(),
  groupSize: z.int(),
  groupTotal: z.string(),
  cartHead: z.uuid().nullish(),
  id: z.uuid(),
  title: z.string(),
  collector: z.object({ id: z.uuid(), name: z.string() }).nullish(),
  state: payment.shape.checkout,
  orderId: z.uuid().nullable(),
  price: z.string(),
  payments: z.array(paymentLine),
});
export type CartSale = z.infer<typeof entry>;
export async function guestCartPayments(
  slug: string,
  entries: { id: string; sku: string; token: string }[],
  signal: AbortSignal
) {
  const { items } = await api(z.object({ items: z.array(entry) }), '', '/guest/cart-status', {
    method: 'POST',
    body: JSON.stringify({ slug, entries }),
    signal,
  });
  return items;
}
export function cartPayments(token: string, ids: string[], signal: AbortSignal) {
  return api(
    z.object({ items: z.array(entry), orders: z.array(z.object({ id: z.uuid(), sku: z.uuid() })) }),
    token,
    `/checkout/cart-status?ids=${ids.map((id) => z.uuid().parse(id)).join(',')}`,
    { signal }
  );
}
export function checkoutHistory(token: string, page: number, signal: AbortSignal) {
  return api(
    z.object({ items: z.array(entry), more: z.boolean() }),
    token,
    `/checkout/results?page=${page}`,
    { signal }
  );
}
export function cancelPayment(token: string, id: string) {
  return api(z.object({ ok: z.literal(true) }), token, `/checkout/${z.uuid().parse(id)}/cancel`, post({}));
}
