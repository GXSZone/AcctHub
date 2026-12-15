import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  products,
  users,
} from '../../worker/db/schema/index';
import { fulfillCompletedGroupBuySession } from '../../worker/domains/commerce/group-buy.fulfill.service';
import * as groupBuyRepo from '../../worker/domains/commerce/group-buy.repo';
import { claimFlashSaleWithCheckpointRepo } from '../../worker/domains/payment/payment.fulfill.repo';
import { claimPaidIntentForFulfillRetryAtomic } from '../../worker/domains/payment/payment.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 61：异步秒杀跨场次 TOCTOU SQL 原子锁与拼团交付 CAS 落败库存回补', () => {
  let ctx: TestAppContext;
  let productId: number;
  let userId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w61-group', name: 'Wave61 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w61-cat', name: 'Wave61 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w61-flash-gb-prod',
        title: 'Wave61 Flash & GroupBuy Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 10,
        salesCount: 0,
        flashSalePrice: 50,
        flashSaleStartAt: '2026-12-14T00:00:00.000Z',
        flashSaleEndAt: '2026-12-20T00:00:00.000Z',
        flashSaleLimit: 5,
        flashSaleSold: 0,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 60,
        groupBuyHours: 24,
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [u] = await ctx.db
      .insert(users)
      .values({
        email: 'w61-buyer@example.test',
        passwordHash: 'hash_w61',
        displayName: 'Wave61 Buyer',
        role: 'member',
        balance: 500,
      })
      .returning({ id: users.id });
    userId = u.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W61-1] atomically rejects rotated or cleared flash-sale campaign in claimFlashSaleWithCheckpointRepo SQL WHERE', async () => {
    const intentNo = 'PI-W61-FLASH-ROTATED';
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: 'ORD-W61-FLASH-1',
      provider: 'alipay',
      userId,
      amountCny: 50,
      payAmount: 50,
      status: 'paid',
      fulfillStatus: 'failed',
      payloadJson: JSON.stringify({
        fulfillment: {
          isFlashSale: true,
          flashSaleStartAt: '2026-12-10T00:00:00.000Z',
        },
      }),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const claimedLease = await claimPaidIntentForFulfillRetryAtomic(ctx.db, intentNo);
    const lease = claimedLease?.fulfill_lease_token
      ? { intentNo, token: claimedLease.fulfill_lease_token }
      : null;
    expect(lease).toBeTruthy();
    if (!lease) throw new Error('expected lease');

    // Round #1 intent attempts to claim while DB is already on Round #2 (2026-12-14T00:00:00.000Z)
    const rotatedClaim = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '2026-12-10T00:00:00.000Z',
    });
    expect(rotatedClaim).toBe(false);

    // Round #2 flashSaleSold must remain untouched (0) and no checkpoint written
    const [prodAfterRotated] = await ctx.db
      .select({ sold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId));
    expect(prodAfterRotated.sold).toBe(0);

    // Matching active campaign succeeds once and is idempotent on re-entry
    const validClaim = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '2026-12-14T00:00:00.000Z',
    });
    expect(validClaim).toBe(true);

    const replayClaim = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '2026-12-14T00:00:00.000Z',
    });
    expect(replayClaim).toBe(true);

    const [prodAfterValid] = await ctx.db
      .select({ sold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId));
    expect(prodAfterValid.sold).toBe(2);
  });

  it('[W61-2] rolls back claimed manual stock and reconciles member status when fulfillCompletedGroupBuySession loses CAS to concurrent refund', async () => {
    const orderNo = 'ORD-W61-GB-RACE';
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW61RACE',
        siteAgentId: 0,
        productId,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'Wave61 Buyer',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 60,
        status: 'completed',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        completedAt: new Date().toISOString(),
      })
      .returning();

    await ctx.db.insert(orders).values({
      orderNo,
      userId,
      productId,
      productOwnerAgentId: 0,
      specId: 'default',
      quantity: 2,
      unitPrice: 60,
      totalAmount: 120,
      contactEmail: 'w61-buyer@example.test',
      status: 'grouping',
      paymentMethod: 'balance',
      productTitle: 'Wave61 Flash & GroupBuy Product',
      groupBuySessionId: session.id,
    });

    const [member] = await ctx.db
      .insert(groupBuyMembers)
      .values({
        sessionId: session.id,
        userId,
        orderNo,
        email: 'w61-buyer@example.test',
        paidAmount: 120,
        promoUsedAmount: 0,
        status: 'paid',
      })
      .returning();

    // Simulate a concurrent admin refund completing right after postLocalStock decremented manualStock
    // right before updateGroupBuyOrderFulfilledRepo CAS runs
    const realFinalize = groupBuyRepo.updateGroupBuyOrderFulfilledRepo;
    vi.spyOn(groupBuyRepo, 'updateGroupBuyOrderFulfilledRepo').mockImplementationOnce(
      async (db, targetOrderNo, patch) => {
        await db.update(orders).set({ status: 'refunded' }).where(eq(orders.orderNo, targetOrderNo));
        return realFinalize(db, targetOrderNo, patch);
      }
    );

    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://shop.example.test');

    // Manual stock (10) and salesCount (0) must be completely restored after CAS conflict
    const [prodAfter] = await ctx.db
      .select({ manualStock: products.manualStock, salesCount: products.salesCount })
      .from(products)
      .where(eq(products.id, productId));
    expect(prodAfter.manualStock).toBe(10);
    expect(prodAfter.salesCount).toBe(0);

    // Group-buy member status must be reconciled to 'refunded' so Cron never spins on it
    const [memberAfter] = await ctx.db
      .select({ status: groupBuyMembers.status })
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.id, member.id));
    expect(memberAfter.status).toBe('refunded');
  });
});
