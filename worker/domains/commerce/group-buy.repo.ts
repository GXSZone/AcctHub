import { roundCurrency } from '@shared/domain/money';
import { and, asc, desc, eq, exists, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import {
  coupons,
  type GroupBuyMemberRow,
  type GroupBuySessionRow,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  products,
  promoTransactions,
  walletEvents,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { prepareAffiliateRewardAfterOrderFinalization } from '../account/affiliate-posting.repo';
import {
  accountCanPost,
  commitWalletEvent,
  promoPosting,
  readWalletEvent,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';
import { clearBalanceOrderStock, directOrderCouponKey } from '../orders/orders.balance-recovery.repo';
import { countUpstreamSaleAfterDelivery } from '../orders/orders.repo';
import { balanceOrderCouponKey } from '../orders/orders.wallet.repo';
import { type PaymentFulfillLease, paymentFulfillLeaseGuard } from '../payment/payment.repo';

export async function createGroupBuySessionRepo(
  db: AppDatabase,
  row: typeof groupBuySessions.$inferInsert
): Promise<GroupBuySessionRow> {
  const [created] = await db.insert(groupBuySessions).values(row).returning();
  return created;
}

export async function findGroupBuySessionByIdRepo(
  db: AppDatabase,
  id: number
): Promise<GroupBuySessionRow | null> {
  const rows = await db.select().from(groupBuySessions).where(eq(groupBuySessions.id, id)).limit(1);
  return rows[0] ?? null;
}

/** 按拼团场次 ID 读取成交拼团单价（供上游异步延迟交付与恢复路径结算分润基数使用） */
export async function findGroupBuySessionPriceByIdRepo(
  db: AppDatabase,
  sessionId: number
): Promise<number | null> {
  const rows = await db
    .select({ groupPrice: groupBuySessions.groupPrice })
    .from(groupBuySessions)
    .where(eq(groupBuySessions.id, sessionId))
    .limit(1);
  if (!rows[0]) return null;
  const price = Number(rows[0].groupPrice);
  return Number.isFinite(price) && price > 0 ? price : null;
}

export async function findGroupBuySessionByCodeRepo(
  db: AppDatabase,
  code: string
): Promise<GroupBuySessionRow | null> {
  const rows = await db
    .select()
    .from(groupBuySessions)
    .where(eq(groupBuySessions.code, code.trim().toUpperCase()))
    .limit(1);
  return rows[0] ?? null;
}

export async function listOpenGroupBuySessionsForProductRepo(
  db: AppDatabase,
  siteAgentId: number,
  productId: number,
  nowIso: string
): Promise<GroupBuySessionRow[]> {
  return db
    .select()
    .from(groupBuySessions)
    .where(
      and(
        eq(groupBuySessions.siteAgentId, siteAgentId),
        eq(groupBuySessions.productId, productId),
        eq(groupBuySessions.status, 'open'),
        sql`datetime(${groupBuySessions.expiresAt}) > datetime(${nowIso})`
      )
    )
    .orderBy(asc(groupBuySessions.expiresAt), desc(groupBuySessions.currentSize))
    .limit(20);
}

export async function findGroupBuyMemberByUserRepo(
  db: AppDatabase,
  sessionId: number,
  userId: number
): Promise<GroupBuyMemberRow | null> {
  const rows = await db
    .select()
    .from(groupBuyMembers)
    .where(and(eq(groupBuyMembers.sessionId, sessionId), eq(groupBuyMembers.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function findGroupBuyMemberByOrderNoRepo(
  db: AppDatabase,
  orderNo: string
): Promise<GroupBuyMemberRow | null> {
  const rows = await db.select().from(groupBuyMembers).where(eq(groupBuyMembers.orderNo, orderNo)).limit(1);
  return rows[0] ?? null;
}

export async function listGroupBuyMembersRepo(
  db: AppDatabase,
  sessionId: number
): Promise<GroupBuyMemberRow[]> {
  return db
    .select()
    .from(groupBuyMembers)
    .where(eq(groupBuyMembers.sessionId, sessionId))
    .orderBy(asc(groupBuyMembers.id));
}

/** 原子增加拼团人数（仅当团仍处于 open 且未满员且未过期） */
export async function joinGroupBuySessionAtomicRepo(
  db: AppDatabase,
  params: {
    sessionId: number;
    userId: number;
    orderNo: string;
    email: string;
    paidAmount: number;
    promoUsedAmount: number;
    nowIso: string;
  }
): Promise<{ joined: boolean; session: GroupBuySessionRow | null }> {
  const updated = await db
    .update(groupBuySessions)
    .set({ currentSize: sql`${groupBuySessions.currentSize} + 1` })
    .where(
      and(
        eq(groupBuySessions.id, params.sessionId),
        eq(groupBuySessions.status, 'open'),
        lt(groupBuySessions.currentSize, groupBuySessions.requiredSize),
        sql`datetime(${groupBuySessions.expiresAt}) > datetime(${params.nowIso})`
      )
    )
    .returning();
  if (!updated[0]) {
    return { joined: false, session: null };
  }
  await db
    .insert(groupBuyMembers)
    .values({
      sessionId: params.sessionId,
      userId: params.userId,
      orderNo: params.orderNo,
      email: params.email,
      paidAmount: params.paidAmount,
      promoUsedAmount: params.promoUsedAmount,
      status: 'paid',
    })
    .onConflictDoNothing();
  return { joined: true, session: updated[0] };
}

/** CAS 原子成团（open -> completed），防止并发最后两人同时触发重复发卡 */
export async function markGroupBuyCompletedCasRepo(
  db: AppDatabase,
  sessionId: number,
  nowIso: string
): Promise<GroupBuySessionRow | null> {
  const rows = await db
    .update(groupBuySessions)
    .set({ status: 'completed', completedAt: nowIso })
    .where(
      and(
        eq(groupBuySessions.id, sessionId),
        eq(groupBuySessions.status, 'open'),
        sql`${groupBuySessions.currentSize} >= ${groupBuySessions.requiredSize}`
      )
    )
    .returning();
  return rows[0] ?? null;
}

/** 扫描已超时的未成团拼团场次（含处于 expired_refunded 但仍有未退 paid 成员的断点场次） */
export async function listExpiredOpenGroupBuysRepo(
  db: AppDatabase,
  nowIso: string
): Promise<GroupBuySessionRow[]> {
  return db
    .select()
    .from(groupBuySessions)
    .where(
      or(
        and(
          eq(groupBuySessions.status, 'open'),
          sql`datetime(${groupBuySessions.expiresAt}) <= datetime(${nowIso})`
        ),
        and(
          eq(groupBuySessions.status, 'expired_refunded'),
          exists(
            db
              .select({ id: groupBuyMembers.id })
              .from(groupBuyMembers)
              .where(
                and(eq(groupBuyMembers.sessionId, groupBuySessions.id), eq(groupBuyMembers.status, 'paid'))
              )
          )
        )
      )
    )
    .limit(50);
}

/** CAS 将超时未成团的拼团置为 expired_refunded */
export async function lockExpiredGroupBuyCasRepo(db: AppDatabase, sessionId: number): Promise<boolean> {
  const rows = await db
    .update(groupBuySessions)
    .set({ status: 'expired_refunded' })
    .where(and(eq(groupBuySessions.id, sessionId), eq(groupBuySessions.status, 'open')))
    .returning({ id: groupBuySessions.id });
  return rows.length > 0;
}

export async function updateGroupBuyMemberStatusRepo(
  db: AppDatabase,
  memberId: number,
  status: 'paid' | 'fulfilled' | 'refunded'
): Promise<void> {
  await db.update(groupBuyMembers).set({ status }).where(eq(groupBuyMembers.id, memberId));
}

/** 查询商品标题（供拼团退款通知邮件使用） */
export async function findProductTitleByIdRepo(db: AppDatabase, productId: number): Promise<string> {
  const rows = await db
    .select({ title: products.title })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  return rows[0]?.title || '';
}

/** 将已入团订单原子绑定拼团场次并推进至 grouping */
export async function markOrderGroupingRepo(
  db: AppDatabase,
  orderNo: string,
  sessionId: number
): Promise<void> {
  await db
    .update(orders)
    .set({ status: 'grouping', groupBuySessionId: sessionId })
    .where(and(eq(orders.orderNo, orderNo), inArray(orders.status, ['processing', 'grouping'])));
}

/** 成团发卡后原子更新订单状态与履约凭证，并同步记录推客待返佣及上游销量 */
export async function updateGroupBuyOrderFulfilledRepo(
  db: AppDatabase,
  orderNo: string,
  patch: Partial<typeof orders.$inferInsert>
): Promise<boolean> {
  const finalize = db
    .update(orders)
    .set(patch)
    .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'grouping')))
    .returning({ id: orders.id });
  const rewards = await prepareAffiliateRewardAfterOrderFinalization(db, orderNo, patch.status);
  const sales =
    patch.status === 'delivered' && patch.fulfillmentSource === 'upstream'
      ? [countUpstreamSaleAfterDelivery(db, orderNo)]
      : [];
  const rows = (await db.batch([finalize, ...sales, ...rewards, clearBalanceOrderStock(db, orderNo)]))[0];
  return rows.length === 1;
}

export type GroupBuyCouponRollback =
  | { kind: 'direct'; couponId: number }
  | { kind: 'balance_order' }
  | { kind: 'payment_intent'; lease: PaymentFulfillLease }
  | { kind: 'auto' };

/** 拼团参团失败/超时未成团原子退款（单批提交钱包余额、推广消费金、优惠券回滚与订单/团员状态） */
export async function refundGroupBuyMemberAtomicallyRepo(
  db: AppDatabase,
  input: {
    orderNo: string;
    userId: number;
    cashAmount: number;
    promoAmount: number;
    memberId?: number;
    couponRollback?: GroupBuyCouponRollback;
    guard?: SQL;
    note: string;
  }
): Promise<{ applied: boolean }> {
  const cashAmount = Math.max(0, roundCurrency(input.cashAmount));
  const promoRequested = Math.max(0, roundCurrency(input.promoAmount));

  let promoToRefund = 0;
  if (promoRequested >= 0.01) {
    const promoRow = await db
      .select({
        outstanding: sql<number>`max(0, round(-coalesce(sum(${promoTransactions.amount}), 0), 2))`,
      })
      .from(promoTransactions)
      .where(
        and(
          eq(promoTransactions.refNo, input.orderNo),
          eq(promoTransactions.userId, input.userId),
          inArray(promoTransactions.type, ['spend', 'refund'])
        )
      )
      .get();
    promoToRefund = Math.min(promoRequested, roundCurrency(Number(promoRow?.outstanding ?? 0)));
  }

  const isAutoRollback = input.couponRollback?.kind === 'auto';
  const [autoOrderRow, autoBalCoupon, autoDirCoupon] = isAutoRollback
    ? await Promise.all([
        db
          .select({
            paymentIntentNo: orders.paymentIntentNo,
            paymentMethod: orders.paymentMethod,
            couponCode: orders.couponCode,
            agentId: orders.agentId,
          })
          .from(orders)
          .where(eq(orders.orderNo, input.orderNo))
          .get(),
        readWalletEvent(db, balanceOrderCouponKey(input.orderNo)),
        readWalletEvent(db, directOrderCouponKey(input.orderNo)),
      ])
    : [undefined, undefined, undefined];

  const leaseGuard =
    input.couponRollback?.kind === 'payment_intent'
      ? paymentFulfillLeaseGuard(input.couponRollback.lease)
      : undefined;

  const event = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('group-buy-refund', input.orderNo),
      amount: cashAmount,
      when: and(
        input.guard,
        leaseGuard,
        exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, input.orderNo), inArray(orders.status, ['processing', 'grouping'])))
        ),
        accountCanPost(db, input.userId, cashAmount)
      ),
    },
    (owned) => {
      const steps: Parameters<Parameters<typeof commitWalletEvent>[2]>[0] extends never
        ? never
        : ReturnType<Parameters<typeof commitWalletEvent>[2]> = [];

      if (cashAmount > 0) {
        steps.push(
          ...walletPosting(db, owned, {
            userId: input.userId,
            type: 'refund',
            amount: cashAmount,
            refNo: input.orderNo,
            note: input.note,
          })
        );
      }

      if (promoToRefund >= 0.01) {
        steps.push(
          ...promoPosting(db, owned, {
            userId: input.userId,
            type: 'refund',
            amount: promoToRefund,
            refNo: input.orderNo,
            note: `${input.note}（退还推广消费金）`,
          })
        );
      }

      if (input.couponRollback?.kind === 'direct') {
        const couponId = input.couponRollback.couponId;
        steps.push({
          statement: db
            .update(coupons)
            .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
            .where(and(eq(coupons.id, couponId), owned)),
          optional: true,
        });
        steps.push({
          statement: db
            .delete(walletEvents)
            .where(and(eq(walletEvents.eventKey, directOrderCouponKey(input.orderNo)), owned)),
          optional: true,
        });
      } else if (input.couponRollback?.kind === 'balance_order') {
        const claimedCoupon = db
          .select({ id: walletEvents.amount })
          .from(walletEvents)
          .where(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)));
        steps.push({
          statement: db
            .update(coupons)
            .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
            .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
          optional: true,
        });
        steps.push({
          statement: db
            .delete(walletEvents)
            .where(and(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)), owned)),
          optional: true,
        });
      } else if (input.couponRollback?.kind === 'payment_intent') {
        const intentCond = eq(paymentIntents.intentNo, input.couponRollback.lease.intentNo);
        const claimedCoupon = db
          .select({
            id: sql<number>`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')`,
          })
          .from(paymentIntents)
          .where(intentCond);
        steps.push({
          statement: db
            .update(coupons)
            .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
            .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
          optional: true,
        });
        steps.push({
          statement: db
            .update(paymentIntents)
            .set({ payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')` })
            .where(and(intentCond, owned)),
          optional: true,
        });
      } else if (input.couponRollback?.kind === 'auto') {
        if (autoBalCoupon) {
          const claimedCoupon = db
            .select({ id: walletEvents.amount })
            .from(walletEvents)
            .where(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)));
          steps.push(
            {
              statement: db
                .update(coupons)
                .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
                .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
              optional: true,
            },
            {
              statement: db
                .delete(walletEvents)
                .where(and(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)), owned)),
              optional: true,
            }
          );
        } else if (autoDirCoupon) {
          const claimedCoupon = db
            .select({ id: walletEvents.amount })
            .from(walletEvents)
            .where(eq(walletEvents.eventKey, directOrderCouponKey(input.orderNo)));
          steps.push(
            {
              statement: db
                .update(coupons)
                .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
                .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
              optional: true,
            },
            {
              statement: db
                .delete(walletEvents)
                .where(and(eq(walletEvents.eventKey, directOrderCouponKey(input.orderNo)), owned)),
              optional: true,
            }
          );
        } else if (autoOrderRow?.paymentIntentNo) {
          // 异步支付单仅按 $.fulfill_coupon_id 精准回滚；若此前已被移除，绝不按 couponCode 二次兜底减扣
          const intentCond = eq(paymentIntents.intentNo, autoOrderRow.paymentIntentNo);
          const claimedCoupon = db
            .select({
              id: sql<number>`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')`,
            })
            .from(paymentIntents)
            .where(intentCond);
          steps.push(
            {
              statement: db
                .update(coupons)
                .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
                .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
              optional: true,
            },
            {
              statement: db
                .update(paymentIntents)
                .set({ payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')` })
                .where(
                  and(
                    intentCond,
                    sql`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id') IS NOT NULL`,
                    owned
                  )
                ),
              optional: true,
            }
          );
        } else if (
          autoOrderRow &&
          !autoOrderRow.paymentIntentNo &&
          autoOrderRow.paymentMethod !== 'balance' &&
          autoOrderRow.couponCode?.trim()
        ) {
          // 历史存量无事件凭证的非余额即时单：按下单站点 (coalesce(agentId, 0), upper(code)) 隔离回滚
          const upperCode = autoOrderRow.couponCode.trim().toUpperCase();
          const fallbackCoupon = db
            .select({ id: coupons.id })
            .from(coupons)
            .where(
              and(
                eq(coupons.ownerAgentId, autoOrderRow.agentId ?? 0),
                sql`upper(${coupons.code}) = ${upperCode}`
              )
            )
            .orderBy(asc(coupons.id))
            .limit(1);
          steps.push({
            statement: db
              .update(coupons)
              .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
              .where(and(eq(coupons.id, sql`(${fallbackCoupon})`), owned)),
            optional: true,
          });
        }
      }

      steps.push(
        db
          .update(orders)
          .set({ status: 'refunded' })
          .where(
            and(eq(orders.orderNo, input.orderNo), inArray(orders.status, ['processing', 'grouping']), owned)
          )
      );

      if (input.memberId) {
        steps.push(
          db
            .update(groupBuyMembers)
            .set({ status: 'refunded' })
            .where(and(eq(groupBuyMembers.id, input.memberId), eq(groupBuyMembers.status, 'paid'), owned))
        );
      }

      if (input.couponRollback?.kind === 'balance_order' || input.couponRollback?.kind === 'auto') {
        steps.push({ statement: clearBalanceOrderStock(db, input.orderNo), optional: true });
      }

      return steps;
    }
  );

  return { applied: event.applied };
}

/** 限时秒杀成交原子递增已售名额（若设置限量，超限时返回 false） */
export async function claimFlashSaleQuotaAtomicRepo(
  db: AppDatabase,
  productId: number,
  qty: number
): Promise<boolean> {
  const rows = await db
    .update(products)
    .set({ flashSaleSold: sql`${products.flashSaleSold} + ${qty}` })
    .where(
      and(
        eq(products.id, productId),
        sql`(${products.flashSaleLimit} <= 0 OR ${products.flashSaleSold} + ${qty} <= ${products.flashSaleLimit})`
      )
    )
    .returning({ id: products.id });
  return rows.length > 0;
}

/** 秒杀履约失败/风控拦截/超时退单时原子回滚已占秒杀名额 */
export async function rollbackFlashSaleQuotaAtomicRepo(
  db: AppDatabase,
  productId: number,
  qty: number,
  guard?: SQL
): Promise<void> {
  if (qty <= 0) return;
  await db
    .update(products)
    .set({ flashSaleSold: sql`MAX(0, ${products.flashSaleSold} - ${qty})` })
    .where(and(eq(products.id, productId), guard));
}
