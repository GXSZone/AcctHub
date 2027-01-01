import { z } from 'zod';
import { cartPlan } from '../../../../../packages/contracts/payment-policy';
import { api } from '../../../shop';
import type { CartItem } from '../lib/cart';
import { type CartSale, cartPayments, guestCartPayments } from './direct-payment';
import { guestReceipts } from './guest-checkout';
import { session } from './orders.api';
export function checkoutPlan(skus: string[], signal: AbortSignal) {
  return api(cartPlan, session(), `/checkout/cart-plan?skus=${skus.join(',')}`, { signal });
}

export function cartToken(member: boolean, slug: string, row: CartItem) {
  if (member) return session();
  const token = guestReceipts().find(
    (g) => g.slug === slug && g.sku === row.sku && g.requestId === row.requestId
  )?.token;
  if (!token) throw new Error('NOT_FOUND');
  return token;
}
export async function cartStatus(member: boolean, slug: string, rows: CartItem[], signal: AbortSignal) {
  const states = new Map<string, ReturnType<typeof cartState>>();
  const ids = rows.flatMap((row) => (row.requestId ? [row.requestId] : []));
  if (!ids.length) return states;
  if (member) {
    const { items, orders } = await cartPayments(session(), ids, signal);
    for (const row of rows) {
      const id = row.requestId;
      if (!id) continue;
      const order = orders.find((o) => o.id === id);
      const line = items.find((s) => s.id === id);
      states.set(
        id,
        line
          ? cartState(line, row.sku)
          : order
            ? { state: order.sku === row.sku ? 'paid' : 'unknown' }
            : { state: 'missing' }
      );
    }
    return states;
  }
  const receipts = guestReceipts().filter((entry) => entry.slug === slug);
  const authorized = rows.flatMap(({ sku, requestId: id }) => {
    if (!id) return [];
    states.set(id, { state: 'unknown' });
    const token = receipts.find((r) => r.requestId === id && r.sku === sku)?.token;
    return token && z.uuidv4().safeParse(token).success ? [{ id, sku, token }] : [];
  });
  for (let i = 0; i < authorized.length && !signal.aborted; i += 10) {
    const batch = authorized.slice(i, i + 10);
    const items = await guestCartPayments(slug, batch, signal);
    for (const { id, sku } of batch) {
      const sale = items.find((item) => item.id === id);
      if (sale) states.set(id, cartState(sale, sku));
    }
  }
  return states;
}
function cartState(sale: CartSale, sku: string) {
  if (!sale) return { state: 'missing' } as const;
  if (sale.sku !== sku) return { state: 'unknown' } as const;
  if (sale.state === 'paid' && sale.orderId) return { state: 'paid' } as const;
  if (sale.payments.some((p) => p.state === 'applied' || p.state === 'unallocated'))
    return { state: 'unknown' } as const;
  if (sale.state === 'expired' || sale.state === 'cancelled') return { state: 'release' } as const;
  if (sale.state !== 'pending') return { state: 'unknown' } as const;
  return { state: 'pending', sale } as const;
}

export function payWalletCart(
  items: { sku: string; requestId: string; expectedCents: string; instant: boolean }[]
) {
  return api(z.object({ orders: z.array(z.uuid()), total: z.string() }), session(), '/orders/cart', {
    method: 'POST',
    body: JSON.stringify({ id: crypto.randomUUID(), items }),
  });
}
