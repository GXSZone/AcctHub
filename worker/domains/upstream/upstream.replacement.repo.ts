import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  mailOutbox,
  orders,
  paymentIntents,
  supportTickets,
  ticketMessages,
  upstreamOrders,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

const pending = inArray(upstreamOrders.status, ['pending', 'timeout_unknown']);

/** 校验在线订单关联的支付单是否已真实确认付款 */
export async function hasPaidOrderPaymentIntentRepo(db: AppDatabase, orderNo: string): Promise<boolean> {
  const [payment] = await db
    .select({ bizType: paymentIntents.bizType, status: paymentIntents.status })
    .from(paymentIntents)
    .where(eq(paymentIntents.bizRef, orderNo))
    .limit(1);
  return payment?.bizType === 'order' && payment.status === 'paid';
}

/** 按工单 ID 查询对应的售后换新上游采购单 */
export async function findReplacementByTicketIdRepo(db: AppDatabase, ticketId: number) {
  const [row] = await db
    .select()
    .from(upstreamOrders)
    .where(eq(upstreamOrders.replacementTicketId, ticketId))
    .limit(1);
  return row ?? null;
}

/** 原子抢占售后换新上游采购单槽位（每张工单仅允许一笔换新采购） */
export async function claimReplacementOrderRepo(db: AppDatabase, values: typeof upstreamOrders.$inferInsert) {
  const [row] = await db.insert(upstreamOrders).values(values).onConflictDoNothing().returning();
  return row ?? null;
}

export async function orphanReplacementRepo(
  db: AppDatabase,
  purchaseId: number,
  data: {
    upstreamOrderNo: string;
    upstreamCost: number;
    cardsJson: string;
  }
) {
  await db
    .update(upstreamOrders)
    .set({ ...data, status: 'orphan', errorMessage: '原交付或发起工单需人工核对' })
    .where(and(eq(upstreamOrders.id, purchaseId), pending));
}

export async function completeReplacementRepo(
  db: AppDatabase,
  input: {
    purchaseId: number;
    orderNo: string;
    ticketId: number;
    previousDelivery: string;
    newDelivery: string;
    cardsJson: string;
    upstreamOrderNo: string;
    actualCost: number;
    reply: string;
  }
) {
  const token = crypto.randomUUID();
  const ownsWrite = sql`EXISTS (SELECT 1 FROM upstream_orders WHERE id = ${input.purchaseId}
    AND replacement_settlement_token = ${token})`;
  const verifiesOrder = sql`EXISTS (SELECT 1 FROM orders WHERE order_no = ${input.orderNo}
    AND status = 'delivered' AND delivered_payload = ${input.previousDelivery})`;
  const verifiesTicket = sql`EXISTS (SELECT 1 FROM support_tickets WHERE id = ${input.ticketId}
    AND order_no = ${input.orderNo} AND status <> 'closed')`;
  const result = await db.batch([
    db
      .update(upstreamOrders)
      .set({
        status: 'succeeded',
        upstreamOrderNo: input.upstreamOrderNo,
        upstreamCost: input.actualCost,
        cardsJson: input.cardsJson,
        replacementSettlementToken: token,
        replacementMailStatus: 'pending',
        errorMessage: '',
        updatedAt: sql`datetime('now')`,
      })
      .where(and(eq(upstreamOrders.id, input.purchaseId), pending, verifiesOrder, verifiesTicket)),
    db
      .update(orders)
      .set({
        deliveredPayload: input.newDelivery,
        upstreamCostTotal: sql`round(${orders.upstreamCostTotal} + ${input.actualCost}, 2)`,
      })
      .where(and(eq(orders.orderNo, input.orderNo), ownsWrite)),
    db.insert(ticketMessages).select(
      db
        .select({
          id: sql<number>`NULL`.as('id'),
          ticketId: sql<number>`${input.ticketId}`.as('ticket_id'),
          senderRole: sql<string>`'admin'`.as('sender_role'),
          senderName: sql<string>`'平台总控客服'`.as('sender_name'),
          content: sql<string>`${input.reply}`.as('content'),
          createdAt: sql<string>`datetime('now')`.as('created_at'),
        })
        .from(upstreamOrders)
        .where(
          and(eq(upstreamOrders.id, input.purchaseId), eq(upstreamOrders.replacementSettlementToken, token))
        )
    ),
    db
      .update(supportTickets)
      .set({ status: 'resolved', updatedAt: sql`datetime('now')` })
      .where(and(eq(supportTickets.id, input.ticketId), ownsWrite)),
  ]);
  return (result[0].meta.changes ?? 0) > 0;
}

export async function retryReplacementMailRepo(db: AppDatabase, ownerAgentId: number, eventKey: string) {
  await db
    .update(mailOutbox)
    .set({ status: 'pending', nextAttemptAt: 0, attempts: 0 })
    .where(
      and(
        eq(mailOutbox.ownerAgentId, ownerAgentId),
        eq(mailOutbox.eventKey, eventKey),
        inArray(mailOutbox.status, ['failed', 'disabled'])
      )
    );
}

export async function rememberReplacementMailStatusRepo(db: AppDatabase, purchaseId: number, status: string) {
  await db
    .update(upstreamOrders)
    .set({ replacementMailStatus: status })
    .where(and(eq(upstreamOrders.id, purchaseId), ne(upstreamOrders.replacementMailStatus, 'sent')));
}
