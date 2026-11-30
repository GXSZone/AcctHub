import { and, desc, eq, inArray } from 'drizzle-orm';
import { type OutboundWebhookRow, orders, outboundWebhooks } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export async function listOutboundWebhooksRepo(
  db: AppDatabase,
  ownerAgentId = 0
): Promise<OutboundWebhookRow[]> {
  return db
    .select()
    .from(outboundWebhooks)
    .where(eq(outboundWebhooks.ownerAgentId, ownerAgentId))
    .orderBy(desc(outboundWebhooks.id));
}

export async function listEnabledOutboundWebhooksRepo(
  db: AppDatabase,
  ownerAgentId = 0
): Promise<OutboundWebhookRow[]> {
  return db
    .select()
    .from(outboundWebhooks)
    .where(and(eq(outboundWebhooks.ownerAgentId, ownerAgentId), eq(outboundWebhooks.enabled, 1)))
    .orderBy(desc(outboundWebhooks.id));
}

export async function findOutboundWebhookByIdRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId = 0
): Promise<OutboundWebhookRow | null> {
  const rows = await db
    .select()
    .from(outboundWebhooks)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.ownerAgentId, ownerAgentId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function createOutboundWebhookRepo(
  db: AppDatabase,
  row: typeof outboundWebhooks.$inferInsert
): Promise<OutboundWebhookRow> {
  const [created] = await db.insert(outboundWebhooks).values(row).returning();
  return created;
}

export async function updateOutboundWebhookRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId: number,
  patch: Partial<typeof outboundWebhooks.$inferInsert>
): Promise<OutboundWebhookRow | null> {
  const rows = await db
    .update(outboundWebhooks)
    .set(patch)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.ownerAgentId, ownerAgentId)))
    .returning();
  return rows[0] ?? null;
}

export async function deleteOutboundWebhookRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId: number
): Promise<boolean> {
  const rows = await db
    .delete(outboundWebhooks)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.ownerAgentId, ownerAgentId)))
    .returning({ id: outboundWebhooks.id });
  return rows.length > 0;
}

export async function recordWebhookDeliveryResultRepo(
  db: AppDatabase,
  id: number,
  status: number,
  error: string
): Promise<void> {
  await db
    .update(outboundWebhooks)
    .set({
      lastStatus: status,
      lastError: error.slice(0, 300),
      lastTriggeredAt: new Date().toISOString(),
    })
    .where(eq(outboundWebhooks.id, id));
}

export async function findOrderForWebhookFulfillRepo(db: AppDatabase, orderNo: string) {
  const rows = await db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
  return rows[0] ?? null;
}

/** CAS 原子将允许范围内的订单推进至已交付，拦截已退款/未付款/风控待审/已交付订单 */
export async function applyWebhookOrderFulfillCasRepo(
  db: AppDatabase,
  orderNo: string,
  allowedStatuses: string[],
  sealedPayload: string
): Promise<boolean> {
  const updated = await db
    .update(orders)
    .set({
      status: 'delivered',
      deliveredPayload: sealedPayload,
      deliveredAt: new Date().toISOString(),
    })
    .where(and(eq(orders.orderNo, orderNo), inArray(orders.status, allowedStatuses)))
    .returning({ id: orders.id });
  return updated.length === 1;
}
