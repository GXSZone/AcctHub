import type { BundleItemRule } from '@shared/domain/commerce-modes';
import type { SQL } from 'drizzle-orm';
import type { Env } from '../../env';
import { INVENTORY_CREDENTIAL_SCOPE, readStoredCredential } from '../../infra/credential-storage';
import type { AppDatabase } from '../../infra/db';
import {
  claimSingleCardAtomic,
  countAvailableCardsForSpecsBatchRepo,
  incrementProductSalesCount,
  listCandidateAvailableCards,
  releaseClaimedCards,
} from '../fulfillment/fulfillment.repo';
import { findBundleProductsByIdsRepo } from './commerce.repo';

export interface EnrichedBundleItem extends BundleItemRule {
  title: string;
  available_stock: number;
}

/** 批量解析多个组合套餐的子商品名称与可用库存，消除列表场景 N+1 查库 */
export async function resolveBundleStockAndTitlesBatch(
  db: AppDatabase,
  bundlesByProductId: Map<number, BundleItemRule[]>
): Promise<Map<number, { maxSets: number; items: EnrichedBundleItem[] }>> {
  const result = new Map<number, { maxSets: number; items: EnrichedBundleItem[] }>();
  if (bundlesByProductId.size === 0) return result;

  const allChildIds = Array.from(
    new Set(
      Array.from(bundlesByProductId.values())
        .flat()
        .map((b) => b.product_id)
    )
  );
  if (allChildIds.length === 0) {
    for (const [bundlePid] of bundlesByProductId) {
      result.set(bundlePid, { maxSets: 0, items: [] });
    }
    return result;
  }

  const prodRows = await findBundleProductsByIdsRepo(db, allChildIds);
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));
  const activeChildIds = Array.from(new Set(prodRows.filter((p) => p.isActive === 1).map((p) => p.id)));
  const cardCountMap = await countAvailableCardsForSpecsBatchRepo(db, activeChildIds);

  for (const [bundlePid, bundleItems] of bundlesByProductId.entries()) {
    if (bundleItems.length === 0) {
      result.set(bundlePid, { maxSets: 0, items: [] });
      continue;
    }
    let maxSets = Number.POSITIVE_INFINITY;
    const enriched: EnrichedBundleItem[] = [];

    for (const item of bundleItems) {
      const prod = prodMap.get(item.product_id);
      if (prod?.isActive !== 1) {
        maxSets = 0;
        enriched.push({
          ...item,
          title: item.title || prod?.title || `#${item.product_id}`,
          available_stock: 0,
        });
        continue;
      }
      const avail = cardCountMap.get(`${prod.ownerAgentId}:${item.product_id}:${item.spec_id}`) ?? 0;
      const setsForThis = Math.floor(avail / Math.max(1, item.quantity));
      maxSets = Math.min(maxSets, setsForThis);
      enriched.push({
        ...item,
        title: item.title || prod.title,
        available_stock: avail,
      });
    }

    result.set(bundlePid, {
      maxSets: Number.isFinite(maxSets) ? Math.max(0, maxSets) : 0,
      items: enriched,
    });
  }

  return result;
}

/** 批量解析单个组合套餐子商品名称与各子项可用库存，并折算出套餐整体最大可售套数 */
export async function resolveBundleStockAndTitles(
  db: AppDatabase,
  bundleItems: BundleItemRule[]
): Promise<{ maxSets: number; items: EnrichedBundleItem[] }> {
  if (bundleItems.length === 0) return { maxSets: 0, items: [] };
  const batch = await resolveBundleStockAndTitlesBatch(db, new Map([[0, bundleItems]]));
  return batch.get(0) ?? { maxSets: 0, items: [] };
}

/**
 * 组合套餐原子多商品发卡引擎：
 * 按子商品清单逐一锁定每个子商品的卡密（支持循环卡密），任一子商品库存不足时自动全量回滚本次已锁定卡密，绝不出现半套交付。
 */
export async function fulfillBundleCardsAtomically(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    bundleProductId: number;
    bundleItems: BundleItemRule[];
    quantity: number;
    guard?: SQL;
    renewLease?: () => Promise<void>;
    alreadyClaimed?: boolean;
    postLocalStock?: (mode: 'cards' | 'seats' | 'manual') => Promise<number | null>;
  }
): Promise<{ ok: true; deliveredLines: string[] } | { ok: false; error: string }> {
  const {
    orderNo,
    bundleProductId,
    bundleItems,
    quantity,
    guard,
    renewLease,
    alreadyClaimed,
    postLocalStock,
  } = params;
  const ids = Array.from(new Set(bundleItems.map((b) => b.product_id)));
  const prodRows = await findBundleProductsByIdsRepo(db, ids);
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));

  const claimedCardIds: number[] = [];
  const deliveredLines: string[] = [];

  const rollback = async () => {
    if (claimedCardIds.length > 0) {
      await renewLease?.();
      await releaseClaimedCards(db, claimedCardIds, orderNo, guard);
    }
  };

  for (const item of bundleItems) {
    const prod = prodMap.get(item.product_id);
    if (!prod) {
      await rollback();
      return { ok: false, error: `组合套餐内的子商品 #${item.product_id} 不存在，已自动取消扣款` };
    }
    const need = Math.max(1, item.quantity) * Math.max(1, quantity);
    const candidates = await listCandidateAvailableCards(
      db,
      item.product_id,
      item.spec_id,
      Math.max(need + 10, need * 2),
      prod.ownerAgentId
    );
    const loopCandidates: Array<{ id: number; cardContent: string }> = [];
    const itemLines: string[] = [];

    for (const card of candidates) {
      if (itemLines.length >= need) break;
      if (Number(card.isLoop || 0) === 1) {
        loopCandidates.push(card);
        continue;
      }
      const cred = await readStoredCredential(env, card.cardContent, INVENTORY_CREDENTIAL_SCOPE);
      const claimed = await claimSingleCardAtomic(db, card.id, orderNo, guard);
      if (claimed) {
        claimedCardIds.push(card.id);
        itemLines.push(`【${item.title || prod.title}】${cred}`);
      }
    }

    if (itemLines.length < need && loopCandidates.length > 0) {
      let idx = 0;
      while (itemLines.length < need) {
        const lc = loopCandidates[idx % loopCandidates.length];
        const cred = await readStoredCredential(env, lc.cardContent, INVENTORY_CREDENTIAL_SCOPE);
        itemLines.push(`【${item.title || prod.title}】${cred}`);
        idx += 1;
      }
    }

    if (itemLines.length < need) {
      await rollback();
      return {
        ok: false,
        error: `组合套餐子商品「${item.title || prod.title}」库存不足（需 ${need} 件，实际仅剩 ${itemLines.length} 件），已自动取消扣款`,
      };
    }

    deliveredLines.push(...itemLines);
  }

  if (postLocalStock && !alreadyClaimed) {
    if ((await postLocalStock('cards')) === null) {
      throw new Error('组合套餐本地库存入账未完成');
    }
    for (const item of bundleItems) {
      await incrementProductSalesCount(db, item.product_id, item.quantity * quantity, guard);
    }
  } else if (!alreadyClaimed) {
    await incrementProductSalesCount(db, bundleProductId, quantity, guard);
    for (const item of bundleItems) {
      await incrementProductSalesCount(db, item.product_id, item.quantity * quantity, guard);
    }
  }
  return { ok: true, deliveredLines };
}
