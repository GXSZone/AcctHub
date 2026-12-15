import { and, asc, eq, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import { orders, upstreamOrders } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export function noOtherActiveOrderPurchase(orderNo: string | SQL, purchaseId: number | SQL) {
  return sql`NOT EXISTS (
    SELECT 1 FROM upstream_orders AS current_attempt
    WHERE current_attempt.local_order_no = ${orderNo}
      AND current_attempt.purpose IN ('order_fulfill', 'manual_retry')
      AND (current_attempt.id > ${purchaseId} OR current_attempt.status != 'failed')
  )`;
}

/** 轮询未结束的采购，以及已落库但尚未更新本地订单的采购结果。 */
export async function listPendingUpstreamOrderIdsRepo(db: AppDatabase, limit = 25): Promise<number[]> {
  const noOtherAttempt = noOtherActiveOrderPurchase(
    sql`${upstreamOrders.localOrderNo}`,
    sql`${upstreamOrders.id}`
  );
  const [inFlightRows, unsyncedSettledRows] = await Promise.all([
    db
      .select({ id: upstreamOrders.id, updatedAt: upstreamOrders.updatedAt })
      .from(upstreamOrders)
      .where(
        and(inArray(upstreamOrders.status, ['pending', 'timeout_unknown']), lt(upstreamOrders.retryCount, 30))
      )
      .orderBy(asc(upstreamOrders.updatedAt), asc(upstreamOrders.id))
      .limit(limit),
    db
      .select({ id: upstreamOrders.id, updatedAt: upstreamOrders.updatedAt })
      .from(upstreamOrders)
      .where(
        and(
          inArray(
            upstreamOrders.localOrderNo,
            db.select({ orderNo: orders.orderNo }).from(orders).where(eq(orders.status, 'upstream_pending'))
          ),
          inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
          or(eq(upstreamOrders.status, 'succeeded'), and(eq(upstreamOrders.status, 'failed'), noOtherAttempt))
        )
      )
      .limit(limit),
  ]);

  const merged = new Map<number, string>();
  for (const row of [...inFlightRows, ...unsyncedSettledRows]) {
    if (!merged.has(row.id)) {
      merged.set(row.id, row.updatedAt);
    }
  }
  return Array.from(merged.entries())
    .sort((a, b) => (a[1] === b[1] ? a[0] - b[0] : a[1].localeCompare(b[1])))
    .slice(0, limit)
    .map(([id]) => id);
}
