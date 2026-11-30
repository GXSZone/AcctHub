import { and, desc, eq, inArray } from 'drizzle-orm';
import { orders, productCards, products } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

const ADMIN_CARDS_TOOLS_IN_CHUNK_SIZE = 50;

/** 分页查询近期卡密记录用于明文反查 */
export async function listRecentCardsForLookupRepo(db: AppDatabase, limit = 1000) {
  return db.select().from(productCards).orderBy(desc(productCards.id)).limit(limit);
}

/** 按命中的商品 ID 集合分片按需查询商品标题，避免全表扫描与超过 D1 100 绑定参数上限 */
export async function listProductTitlesByIdsRepo(
  db: AppDatabase,
  productIds: number[]
): Promise<Map<number, string>> {
  const uniqueIds = Array.from(new Set(productIds)).filter((id) => Number.isSafeInteger(id) && id > 0);
  const out = new Map<number, string>();
  if (uniqueIds.length === 0) return out;
  for (let i = 0; i < uniqueIds.length; i += ADMIN_CARDS_TOOLS_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + ADMIN_CARDS_TOOLS_IN_CHUNK_SIZE);
    const rows = await db
      .select({ id: products.id, title: products.title })
      .from(products)
      .where(inArray(products.id, chunk));
    for (const row of rows) {
      out.set(row.id, row.title);
    }
  }
  return out;
}

/** 按命中的订单号分片批量查询买家联系邮箱、IP 与订单状态（单片 <= 50 防 D1 参数上限） */
export async function listOrdersContactByOrderNosRepo(db: AppDatabase, orderNos: string[]) {
  const uniqueNos = Array.from(new Set(orderNos)).filter(Boolean);
  if (uniqueNos.length === 0) return [];
  const rows: Array<{
    orderNo: string;
    contactEmail: string;
    buyerIp: string;
    status: string;
  }> = [];
  for (let i = 0; i < uniqueNos.length; i += ADMIN_CARDS_TOOLS_IN_CHUNK_SIZE) {
    const chunk = uniqueNos.slice(i, i + ADMIN_CARDS_TOOLS_IN_CHUNK_SIZE);
    const part = await db
      .select({
        orderNo: orders.orderNo,
        contactEmail: orders.contactEmail,
        buyerIp: orders.buyerIp,
        status: orders.status,
      })
      .from(orders)
      .where(inArray(orders.orderNo, chunk));
    rows.push(...part);
  }
  return rows;
}

/** 查询指定商品的未售可用卡密 */
export async function listAvailableCardsByProductRepo(
  db: AppDatabase,
  productId: number,
  specId?: string,
  limit = 5000
) {
  const conds = [eq(productCards.productId, productId), eq(productCards.status, 'available')];
  if (specId?.trim()) conds.push(eq(productCards.specId, specId.trim()));
  return db
    .select({ cardContent: productCards.cardContent })
    .from(productCards)
    .where(and(...conds))
    .orderBy(desc(productCards.id))
    .limit(limit);
}
