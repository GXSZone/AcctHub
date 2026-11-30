import { and, desc, eq, exists, inArray, ne, not, or, sql } from 'drizzle-orm';
import { orders, paymentIntents, walletEvents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { walletEventKey } from '../account/wallet-event.repo';
import { buildClearImmediateRiskFlashSaleStatement } from '../orders/orders.balance-recovery.repo';

export async function searchAdminOrdersRepo(
  db: AppDatabase,
  query: { q?: string; status?: string; payment_method?: string; page: number; page_size: number }
) {
  const conds = [];
  if (query.q) {
    const pattern = `%${query.q.toLowerCase()}%`;
    conds.push(
      or(
        sql`lower(${orders.orderNo}) LIKE ${pattern}`,
        sql`lower(${orders.publicOrderNo}) LIKE ${pattern}`,
        sql`lower(${orders.contactEmail}) LIKE ${pattern}`,
        sql`lower(${orders.buyerIp}) LIKE ${pattern}`,
        sql`lower(${orders.productTitle}) LIKE ${pattern}`
      )
    );
  }
  if (query.status && query.status !== 'all') {
    conds.push(eq(orders.status, query.status));
  }
  if (query.payment_method && query.payment_method !== 'all') {
    conds.push(eq(orders.paymentMethod, query.payment_method));
  }
  const whereClause = conds.length > 0 ? and(...conds) : undefined;
  const pageSize = query.page_size;
  const offset = (query.page - 1) * pageSize;

  const [countRows, rows] = await Promise.all([
    db.select({ c: sql<number>`count(*)` }).from(orders).where(whereClause),
    db.select().from(orders).where(whereClause).orderBy(desc(orders.id)).limit(pageSize).offset(offset),
  ]);
  return { total: Number(countRows[0]?.c || 0), rows };
}

export async function findPaymentIntentByNoRepo(db: AppDatabase, intentNo: string) {
  const rows = await db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, intentNo)).limit(1);
  return rows[0] ?? null;
}

export async function lockOrderForAdminFulfillCasRepo(
  db: AppDatabase,
  orderNo: string,
  allowedStatuses: string[]
): Promise<boolean> {
  const locked = await db
    .update(orders)
    .set({ status: 'processing' })
    .where(and(eq(orders.orderNo, orderNo), inArray(orders.status, allowedStatuses)))
    .returning({ id: orders.id });
  return locked.length === 1;
}

export async function restoreOrderStatusRepo(
  db: AppDatabase,
  orderNo: string,
  status: string
): Promise<void> {
  await db
    .update(orders)
    .set({ status })
    .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing')));
}

export async function completeAdminOrderFulfillRepo(
  db: AppDatabase,
  orderNo: string,
  patch: Partial<typeof orders.$inferInsert>
): Promise<void> {
  const updateOrder = db.update(orders).set(patch).where(eq(orders.orderNo, orderNo));
  if (patch.status && patch.status !== 'risk_review') {
    await db.batch([
      updateOrder,
      buildClearImmediateRiskFlashSaleStatement(
        db,
        orderNo,
        exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, orderNo), ne(orders.status, 'risk_review')))
        )
      ),
    ]);
    return;
  }
  await updateOrder;
}

/**
 * 仅当订单处于 processing 锁定态且同时存在直收底价扣款与退还事件（已借已还净额为 0）时，
 * 原子清除旧事件对，使管理员补货后二次放行可重新扣底价，同时完整保留不可变钱包流水。
 */
export async function clearRefundedDirectCollectFloorEventsRepo(
  db: AppDatabase,
  orderNo: string
): Promise<void> {
  const debitKey = walletEventKey('direct-collect-floor', orderNo);
  const refundKey = walletEventKey('direct-collect-floor-refund', orderNo);
  const isProcessing = exists(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing')))
  );
  const hasRefund = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, refundKey))
  );
  const hasDebit = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, debitKey))
  );
  await db.batch([
    db.delete(walletEvents).where(and(eq(walletEvents.eventKey, debitKey), isProcessing, hasRefund)),
    db.delete(walletEvents).where(and(eq(walletEvents.eventKey, refundKey), isProcessing, not(hasDebit))),
  ]);
}
