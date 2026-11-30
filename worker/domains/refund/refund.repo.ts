import { roundCurrency, subMoney } from '@shared/domain/money';
import { and, eq, exists, gt, inArray, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import {
  affiliateLedgers,
  agents,
  commissionLedger,
  type OrderRefund,
  type OrderRow,
  orderRefunds,
  orders,
  paymentIntents,
  productCards,
  products,
  promoTransactions,
  type RefundMode,
  type RefundRoute,
  type RefundStatus,
  refundCommissionRecoveries,
  refundPolicies,
  upstreamOrders,
  users,
  walletTransactions,
} from '../../db/schema/index';
import { type AppDatabase, createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import {
  accountCanPost,
  commitWalletEvent,
  promoPosting,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';

import { buildClearImmediateRiskFlashSaleStatement } from '../orders/orders.balance-recovery.repo';
import { RECEIVABLE_OFFSET_MAX_ATTEMPTS } from './recovery-offset.repo';

export {
  buildReceivableOffsetSteps,
  buildReceivableOffsetWhenGuards,
  getAgentTotalReceivableRepo,
  listOpenCommissionReceivablesByAgentIds,
  type OpenCommissionReceivable,
  type PlannedReceivableOffset,
  planReceivableOffsets,
  RECEIVABLE_OFFSET_MAX_ATTEMPTS,
} from './recovery-offset.repo';

type Statement = BatchItem<'sqlite'>;

const refundPollBatchSize = 6;
const refundPollLeaseSeconds = 120;

function refundPollLeaseGuard(token: string) {
  return and(
    eq(orderRefunds.completionToken, token),
    sql`${orderRefunds.updatedAt} > datetime('now', ${`-${refundPollLeaseSeconds} seconds`})`
  );
}

/** 根据订单号查询目标订单（供退款域使用）。 */
export async function findRefundTargetOrderRepo(d1: D1Database, orderNo: string) {
  return createDb(d1).select().from(orders).where(eq(orders.orderNo, orderNo)).get();
}

/** 根据支付单号查询关联支付记录（供退款域使用）。 */
export async function findRefundPaymentIntentRepo(d1: D1Database, intentNo: string) {
  return createDb(d1).select().from(paymentIntents).where(eq(paymentIntents.intentNo, intentNo)).get();
}

/** 保存全局全站退款策略（manual / automatic）。 */
export async function upsertRefundPolicyRepo(d1: D1Database, mode: RefundMode) {
  await createDb(d1).insert(refundPolicies).values({ siteAgentId: 0, mode }).onConflictDoUpdate({
    target: refundPolicies.siteAgentId,
    set: { mode },
  });
}

/** 最久未查询的事件先认领。进程中断后，后续任务可接管过期租约。 */
export async function claimRefundPollBatch(d1: D1Database, token: string) {
  const db = createDb(d1);
  const dueSubquery = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(
      and(
        eq(orderRefunds.mode, 'automatic'),
        eq(orderRefunds.route, 'original_payment'),
        eq(orderRefunds.provider, 'stripe'),
        inArray(orderRefunds.status, ['submitting', 'pending', 'unknown']),
        sql`${orderRefunds.updatedAt} <= datetime('now', ${`-${refundPollLeaseSeconds} seconds`})`
      )
    )
    .orderBy(orderRefunds.updatedAt, orderRefunds.orderNo)
    .limit(refundPollBatchSize);

  return db
    .update(orderRefunds)
    .set({ completionToken: token, updatedAt: sql`datetime('now')` })
    .where(inArray(orderRefunds.orderNo, dueSubquery))
    .returning();
}

export async function releaseRefundPollLease(d1: D1Database, orderNo: string, token: string) {
  await createDb(d1)
    .update(orderRefunds)
    .set({ completionToken: null })
    .where(and(eq(orderRefunds.orderNo, orderNo), eq(orderRefunds.completionToken, token)));
}

export async function readOrderRefund(d1: D1Database, orderNo: string) {
  const [row] = await createDb(d1).select().from(orderRefunds).where(eq(orderRefunds.orderNo, orderNo));
  return row;
}

export async function readRefundMode(d1: D1Database) {
  const [row] = await createDb(d1).select().from(refundPolicies).where(eq(refundPolicies.siteAgentId, 0));
  return row?.mode ?? 'manual';
}

export async function insertOrderRefund(
  d1: D1Database,
  order: OrderRow,
  input: Omit<typeof orderRefunds.$inferInsert, 'orderNo' | 'mode'>
) {
  const db = createDb(d1);
  const activeUpstream = db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.localOrderNo, orders.orderNo),
        inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown', 'orphan', 'succeeded'])
      )
    );
  const existingWalletRefund = db
    .select({ id: walletTransactions.id })
    .from(walletTransactions)
    .where(
      and(
        eq(walletTransactions.refNo, orders.orderNo),
        eq(walletTransactions.userId, orders.userId),
        inArray(walletTransactions.type, ['refund', 'refund_compensation']),
        gt(walletTransactions.amount, 0)
      )
    );

  return db
    .insert(orderRefunds)
    .select(
      db
        .select({
          orderNo: orders.orderNo,
          operationId: sql<string>`${input.operationId}`.as('operation_id'),
          siteAgentId: sql<number>`${input.siteAgentId}`.as('site_agent_id'),
          mode: sql<RefundMode>`COALESCE((SELECT mode FROM refund_policies WHERE site_agent_id = 0), 'manual')`.as(
            'mode'
          ),
          route: sql<RefundRoute>`${input.route}`.as('route'),
          status: sql<RefundStatus>`${input.status}`.as('status'),
          provider: sql<string>`${input.provider}`.as('provider'),
          paymentIntentNo: sql<string | null>`${input.paymentIntentNo ?? null}`.as('payment_intent_no'),
          originalPayment: sql<string>`${input.originalPayment}`.as('original_payment'),
          currency: sql<string>`${input.currency}`.as('currency'),
          amount: sql<number>`${input.amount}`.as('amount'),
          amountCny: sql<number>`${input.amountCny}`.as('amount_cny'),
          providerRefundId: sql<string | null>`null`.as('provider_refund_id'),
          proofReference: sql<string | null>`null`.as('proof_reference'),
          completionToken: sql<string | null>`null`.as('completion_token'),
          createdAt: sql<string>`datetime('now')`.as('created_at'),
          updatedAt: sql<string>`datetime('now')`.as('updated_at'),
        })
        .from(orders)
        .where(
          and(
            eq(orders.orderNo, order.orderNo),
            eq(orders.status, order.status),
            or(ne(orders.status, 'fulfillment_failed'), notExists(activeUpstream)),
            notExists(existingWalletRefund)
          )
        )
    )
    .onConflictDoNothing({ target: orderRefunds.orderNo });
}

export async function updateProviderRefund(
  d1: D1Database,
  event: OrderRefund,
  status: 'submitting' | 'manual_required' | 'pending' | 'unknown' | 'failed',
  providerRefundId?: string,
  pollLease?: string
) {
  const [row] = await createDb(d1)
    .update(orderRefunds)
    .set({
      status,
      providerRefundId: providerRefundId ?? event.providerRefundId,
      updatedAt: sql`datetime('now')`,
      completionToken: null,
    })
    .where(
      and(
        eq(orderRefunds.orderNo, event.orderNo),
        eq(orderRefunds.status, event.status),
        event.providerRefundId === null
          ? isNull(orderRefunds.providerRefundId)
          : eq(orderRefunds.providerRefundId, event.providerRefundId),
        pollLease ? refundPollLeaseGuard(pollLease) : undefined
      )
    )
    .returning();
  return row;
}

interface CommissionRecoveryPlanItem {
  beneficiaryAgentId: number;
  userId: number;
  assessed: number;
  recovered: number;
  receivable: number;
}

async function prepareRefundAccountingPlan(db: AppDatabase, order: OrderRow) {
  const [promoNetRow, settledAffiliateRow, commRows] = await Promise.all([
    order.userId
      ? db
          .select({
            net: sql<number>`COALESCE(round(-SUM(${promoTransactions.amount}), 2), 0)`,
          })
          .from(promoTransactions)
          .where(
            and(
              eq(promoTransactions.refNo, order.orderNo),
              eq(promoTransactions.userId, order.userId),
              inArray(promoTransactions.type, ['spend', 'refund'])
            )
          )
          .get()
      : Promise.resolve(undefined),
    db
      .select({
        referrerUserId: affiliateLedgers.referrerUserId,
        rewardAmount: affiliateLedgers.rewardAmount,
        referrerPromoBalance: users.promoBalance,
      })
      .from(affiliateLedgers)
      .leftJoin(users, eq(users.id, affiliateLedgers.referrerUserId))
      .where(and(eq(affiliateLedgers.orderNo, order.orderNo), eq(affiliateLedgers.status, 'settled')))
      .get(),
    db
      .select({
        beneficiaryAgentId: commissionLedger.beneficiaryAgentId,
        userId: agents.userId,
        assessed: sql<number>`round(SUM(${commissionLedger.amount}), 2)`,
        balance: users.balance,
      })
      .from(commissionLedger)
      .innerJoin(agents, eq(agents.id, commissionLedger.beneficiaryAgentId))
      .leftJoin(users, eq(users.id, agents.userId))
      .where(and(eq(commissionLedger.orderNo, order.orderNo), gt(commissionLedger.amount, 0)))
      .groupBy(commissionLedger.beneficiaryAgentId, agents.userId, users.balance),
  ]);

  const promoRefundAmt =
    order.userId && Number(promoNetRow?.net || 0) > 0 ? roundCurrency(Number(promoNetRow?.net || 0)) : 0;

  const affiliatePlan = settledAffiliateRow
    ? {
        referrerUserId: settledAffiliateRow.referrerUserId,
        clawbackAmt: roundCurrency(
          Math.min(
            settledAffiliateRow.rewardAmount,
            Math.max(0, Number(settledAffiliateRow.referrerPromoBalance ?? 0))
          )
        ),
      }
    : null;

  const recoveries: CommissionRecoveryPlanItem[] = commRows.map((row) => {
    const assessed = roundCurrency(Number(row.assessed || 0));
    const recovered = roundCurrency(Math.min(assessed, Math.max(0, Number(row.balance ?? 0))));
    const receivable = roundCurrency(Math.max(0, subMoney(assessed, recovered)));
    return {
      beneficiaryAgentId: row.beneficiaryAgentId,
      userId: row.userId,
      assessed,
      recovered,
      receivable,
    };
  });

  return { promoRefundAmt, affiliatePlan, recoveries };
}

/** 通过 commitWalletEvent 将退款终态与全链路资金、分润追回及状态联动作为单个原子 D1 batch 提交。 */
export async function finishOrderRefund(
  d1: D1Database,
  order: OrderRow,
  event: OrderRefund,
  proof?: { reference: string; providerRefundId?: string },
  pollLease?: string
) {
  const db = createDb(d1);
  const eventKey = walletEventKey('order-refund', order.orderNo);
  const maxAttempts = RECEIVABLE_OFFSET_MAX_ATTEMPTS;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const plan = await prepareRefundAccountingPlan(db, order);
    const refundRowMatch = and(
      eq(orderRefunds.orderNo, order.orderNo),
      eq(orderRefunds.status, event.status),
      event.providerRefundId === null
        ? isNull(orderRefunds.providerRefundId)
        : eq(orderRefunds.providerRefundId, event.providerRefundId),
      pollLease ? refundPollLeaseGuard(pollLease) : undefined
    );
    const orderRowMatch = and(eq(orders.orderNo, order.orderNo), eq(orders.status, order.status));

    try {
      const outcome = await commitWalletEvent(
        db,
        {
          eventKey,
          amount: event.amountCny,
          when: and(
            exists(db.select({ orderNo: orderRefunds.orderNo }).from(orderRefunds).where(refundRowMatch)),
            exists(db.select({ id: orders.id }).from(orders).where(orderRowMatch)),
            event.route === 'original_payment'
              ? undefined
              : order.userId
                ? accountCanPost(db, order.userId, event.amountCny)
                : sql`0`,
            plan.promoRefundAmt > 0 && order.userId
              ? accountCanPost(db, order.userId, plan.promoRefundAmt, true)
              : undefined,
            plan.affiliatePlan
              ? exists(
                  db
                    .select({ id: affiliateLedgers.id })
                    .from(affiliateLedgers)
                    .where(
                      and(eq(affiliateLedgers.orderNo, order.orderNo), eq(affiliateLedgers.status, 'settled'))
                    )
                )
              : undefined,
            plan.affiliatePlan && plan.affiliatePlan.clawbackAmt > 0
              ? accountCanPost(db, plan.affiliatePlan.referrerUserId, -plan.affiliatePlan.clawbackAmt, true)
              : undefined,
            ...plan.recoveries
              .filter((r) => r.recovered > 0)
              .map((r) => accountCanPost(db, r.userId, -r.recovered))
          ),
        },
        (owned) => {
          const steps: (Statement | { statement: Statement; optional: true })[] = [
            db
              .update(orderRefunds)
              .set({
                status: 'succeeded',
                completionToken: null,
                proofReference: proof?.reference ?? null,
                providerRefundId: proof?.providerRefundId ?? event.providerRefundId,
                updatedAt: sql`datetime('now')`,
              })
              .where(and(refundRowMatch, owned)),
          ];

          if (event.route !== 'original_payment' && event.amountCny > 0 && order.userId) {
            const type = event.route === 'wallet' ? 'refund' : 'refund_compensation';
            steps.push(
              ...walletPosting(db, owned, {
                userId: order.userId,
                type,
                amount: event.amountCny,
                refNo: order.orderNo,
                note: type === 'refund' ? '订单钱包退款' : '在线付款异常钱包补偿',
              })
            );
          }

          if (plan.promoRefundAmt > 0 && order.userId) {
            steps.push(
              ...promoPosting(db, owned, {
                userId: order.userId,
                type: 'refund',
                amount: plan.promoRefundAmt,
                refNo: order.orderNo,
                note: '订单退款退回推广消费金',
              })
            );
          }

          if (plan.affiliatePlan) {
            steps.push(
              db
                .update(affiliateLedgers)
                .set({
                  status: 'clawed_back',
                  clawedBackAmount: plan.affiliatePlan.clawbackAmt,
                })
                .where(
                  and(
                    eq(affiliateLedgers.orderNo, order.orderNo),
                    eq(affiliateLedgers.status, 'settled'),
                    owned
                  )
                )
            );
            if (plan.affiliatePlan.clawbackAmt > 0) {
              steps.push(
                ...promoPosting(db, owned, {
                  userId: plan.affiliatePlan.referrerUserId,
                  type: 'clawback',
                  amount: -plan.affiliatePlan.clawbackAmt,
                  refNo: order.orderNo,
                  note: '关联订单退款追缴退佣',
                })
              );
            }
          }

          // 逐个受益代理原子执行：登记追回台账 -> 扣减累计佣金 -> 先扣余额再写钱包流水 -> 写负向佣金冲正
          for (const rec of plan.recoveries) {
            steps.push(
              db.insert(refundCommissionRecoveries).select(sql`
                select ${order.orderNo}, ${rec.beneficiaryAgentId}, ${rec.userId},
                ${rec.assessed}, ${rec.recovered}, ${rec.receivable} where ${owned}
              `),
              db
                .update(agents)
                .set({
                  totalCommission: sql`MAX(0, round(${agents.totalCommission} - ${rec.assessed}, 2))`,
                })
                .where(and(eq(agents.id, rec.beneficiaryAgentId), owned))
            );
            if (rec.recovered > 0) {
              steps.push(
                ...walletPosting(db, owned, {
                  userId: rec.userId,
                  type: 'refund',
                  amount: -rec.recovered,
                  refNo: order.orderNo,
                  note: '订单退款实际追回代理分润',
                }),
                db.insert(commissionLedger).select(sql`
                  select null, ${order.orderNo}, ${rec.beneficiaryAgentId}, ${order.agentId ?? rec.beneficiaryAgentId},
                  0, 'refund_reversal', ${-rec.recovered}, '订单退款实际追回代理分润', datetime('now') where ${owned}
                `)
              );
            }
          }

          if (order.status === 'delivered' || order.status === 'paid') {
            steps.push({
              statement: db
                .update(products)
                .set({ salesCount: sql`MAX(0, ${products.salesCount} - ${order.quantity})` })
                .where(and(eq(products.id, order.productId), owned)),
              optional: true,
            });
          }

          if (
            order.agentId &&
            (order.status === 'delivered' || order.status === 'paid' || plan.recoveries.length > 0)
          ) {
            steps.push({
              statement: db
                .update(agents)
                .set({ totalRevenue: sql`MAX(0, round(${agents.totalRevenue} - ${event.amountCny}, 2))` })
                .where(and(eq(agents.id, order.agentId), owned)),
              optional: true,
            });
          }

          steps.push(
            {
              statement: db
                .update(productCards)
                .set({ status: 'quarantined' })
                .where(
                  and(eq(productCards.orderNo, order.orderNo), ne(productCards.status, 'quarantined'), owned)
                ),
              optional: true,
            },
            {
              statement: db
                .update(upstreamOrders)
                .set({ status: 'refunded' })
                .where(
                  and(
                    eq(upstreamOrders.localOrderNo, order.orderNo),
                    inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
                    owned
                  )
                ),
              optional: true,
            },
            db
              .update(orders)
              .set({
                status: 'refunded',
                upstreamStatus: sql`CASE WHEN ${orders.upstreamStatus} = 'none' THEN 'none' ELSE 'refunded' END`,
              })
              .where(and(orderRowMatch, owned)),
            {
              statement: buildClearImmediateRiskFlashSaleStatement(db, order.orderNo, owned),
              optional: true,
            }
          );

          return steps;
        }
      );

      if (outcome.applied) return;
      if (outcome.amount !== null) {
        throw Errors.conflict('退款进度已变化，或账户无法记账，请刷新后核对');
      }

      // 未应用时确认是并发状态/租约已变化，还是因预读到实际执行期间余额变动触发的重算重试
      const [latestRefund, latestOrder] = await Promise.all([
        readOrderRefund(d1, order.orderNo),
        findRefundTargetOrderRepo(d1, order.orderNo),
      ]);
      const stateStillEligible =
        latestRefund?.status === event.status &&
        latestRefund.providerRefundId === event.providerRefundId &&
        latestOrder?.status === order.status &&
        (!pollLease || latestRefund.completionToken === pollLease);

      if (!stateStillEligible || attempt === maxAttempts - 1) {
        throw Errors.conflict('退款进度已变化，或账户无法记账，请刷新后核对');
      }
    } catch (error) {
      if (
        /uq_order_refund_(proof|provider_id)|order_refunds\.provider, order_refunds\.(proof_reference|provider_refund_id)/.test(
          String(error)
        )
      ) {
        throw Errors.conflict('退款证明编号已用于其他订单');
      }
      throw error;
    }
  }
}
