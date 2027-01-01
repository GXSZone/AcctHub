import type Stripe from 'stripe';
import type { Gateway } from '../payments/index.ts';

// 创建回执丢失后只沿原支付单核对。跨页重复、游标异常或列表不完整时保留原状态。
export async function refundEvidence(g: Gateway, payment: string, key: 'attempt' | 'partial', id: string) {
  let found: Stripe.Refund | undefined;
  let cursor: string | undefined;
  const visited = new Set<string>();
  for (;;) {
    const page = await g.stripe.refunds.list({
      payment_intent: payment,
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    });
    for (const row of page.data) {
      if (row.metadata?.[key] !== id) continue;
      if (found) return null;
      found = row;
    }
    if (!page.has_more) return found ?? null;
    cursor = page.data.at(-1)?.id;
    if (!cursor || visited.has(cursor)) return null;
    visited.add(cursor);
  }
}
