import { and, asc, eq, gt, inArray, isNotNull, ne, type SQL } from 'drizzle-orm';
import { orders, productCards, products } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

/** 批量查询组合套餐子商品基础信息（自动去重并按 <= 50 分片，适配 Cloudflare D1 100 绑定参数硬上限） */
export async function findBundleProductsByIdsRepo(db: AppDatabase, productIds: number[]) {
  const uniqueIds = Array.from(new Set(productIds.filter((id) => Number.isSafeInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return [];
  const CHUNK_SIZE = 50;
  const rows: Array<{
    id: number;
    title: string;
    ownerAgentId: number;
    isActive: number;
  }> = [];
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const part = await db
      .select({
        id: products.id,
        title: products.title,
        ownerAgentId: products.ownerAgentId,
        isActive: products.isActive,
      })
      .from(products)
      .where(inArray(products.id, chunk));
    rows.push(...part);
  }
  return rows;
}

/** 查询前台可预选卡密公开标签列表（严禁返回卡密内容） */
export async function listPublicSelectableCardsRepo(
  db: AppDatabase,
  productId: number,
  ownerAgentId: number,
  specId = ''
) {
  const conds = [
    eq(productCards.productId, productId),
    eq(productCards.ownerAgentId, ownerAgentId),
    eq(productCards.status, 'available'),
    ne(productCards.publicLabel, ''),
  ];
  if (specId.trim()) {
    conds.push(eq(productCards.specId, specId.trim()));
  }
  return db
    .select({
      id: productCards.id,
      publicLabel: productCards.publicLabel,
      selectFee: productCards.selectFee,
    })
    .from(productCards)
    .where(and(...conds))
    .orderBy(asc(productCards.id))
    .limit(100);
}

/** 按 ID 查询卡密归属与加价信息（用于下单前预检） */
export async function findSelectableCardByIdRepo(db: AppDatabase, cardId: number) {
  const rows = await db
    .select({
      id: productCards.id,
      productId: productCards.productId,
      ownerAgentId: productCards.ownerAgentId,
      specId: productCards.specId,
      status: productCards.status,
      publicLabel: productCards.publicLabel,
      selectFee: productCards.selectFee,
    })
    .from(productCards)
    .where(eq(productCards.id, cardId))
    .limit(1);
  return rows[0] ?? null;
}

/** 履约时二次核验预选卡密归属、规格与可用状态 */
export async function findAvailableSelectableCardForFulfillRepo(
  db: AppDatabase,
  params: {
    cardId: number;
    productId: number;
    productOwnerAgentId: number;
    specId: string;
  }
) {
  const rows = await db
    .select({
      id: productCards.id,
      cardContent: productCards.cardContent,
      isLoop: productCards.isLoop,
      publicLabel: productCards.publicLabel,
    })
    .from(productCards)
    .where(
      and(
        eq(productCards.id, params.cardId),
        eq(productCards.productId, params.productId),
        eq(productCards.ownerAgentId, params.productOwnerAgentId),
        eq(productCards.specId, params.specId),
        eq(productCards.status, 'available')
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/** 查询指定商品与规格的可用循环卡密（用于余额恢复与断点重入） */
export async function listAvailableLoopCardsForSpecRepo(
  db: AppDatabase,
  params: {
    productId: number;
    productOwnerAgentId: number;
    specId: string;
  }
) {
  return db
    .select({
      id: productCards.id,
      cardContent: productCards.cardContent,
      publicLabel: productCards.publicLabel,
    })
    .from(productCards)
    .where(
      and(
        eq(productCards.productId, params.productId),
        eq(productCards.ownerAgentId, params.productOwnerAgentId),
        eq(productCards.specId, params.specId),
        eq(productCards.status, 'available'),
        eq(productCards.isLoop, 1)
      )
    )
    .orderBy(asc(productCards.id))
    .limit(20);
}

/** 查询待发送订阅到期续费提醒的已交付订单 */
export async function listExpiringDeliveredOrdersRepo(db: AppDatabase, limit = 100) {
  return db
    .select({
      id: orders.id,
      orderNo: orders.orderNo,
      publicOrderNo: orders.publicOrderNo,
      agentId: orders.agentId,
      contactEmail: orders.contactEmail,
      productId: orders.productId,
      productTitle: orders.productTitle,
      specId: orders.specId,
      specName: orders.specName,
      lookupUrl: orders.lookupUrl,
      warrantyType: orders.warrantyType,
      warrantyDays: orders.warrantyDays,
      deliveredAt: orders.deliveredAt,
    })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'delivered'),
        eq(orders.renewalRemindedAt, ''),
        gt(orders.warrantyDays, 0),
        isNotNull(orders.deliveredAt)
      )
    )
    .limit(limit);
}

/** CAS 原子标记订单已完成续费提醒，防止并发定时任务重复发信 */
export async function markOrderRenewalRemindedCasRepo(
  db: AppDatabase,
  orderId: number,
  nowIso: string,
  guard?: SQL
): Promise<boolean> {
  const marked = await db
    .update(orders)
    .set({ renewalRemindedAt: nowIso })
    .where(and(eq(orders.id, orderId), eq(orders.renewalRemindedAt, ''), guard))
    .returning({ id: orders.id });
  return marked.length === 1;
}
