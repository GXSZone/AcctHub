import { and, asc, eq, exists, gte, inArray, or, type SQL, sql } from 'drizzle-orm';
import { coupons, orders, products, walletEvents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { commitWalletEvent, readWalletEvent, walletEventKey } from '../account/wallet-event.repo';
import {
  balanceOrderCouponKey,
  balanceOrderExpired,
  balanceOrderRiskFlashSaleKey,
  directOrderCouponKey,
  orderDebitKey,
} from './orders.wallet.repo';

export { balanceOrderRiskFlashSaleKey, directOrderCouponKey };

export type LocalStockMode = 'cards' | 'manual' | 'seats';

const stockModes = ['cards', 'manual', 'seats'] as const;
const localStockKey = (orderNo: string, mode: LocalStockMode) =>
  walletEventKey('balance-order-stock', orderNo, mode);
export const balanceOrderFlashSaleKey = (orderNo: string) =>
  walletEventKey('balance-order-flash-sale', orderNo);

/** 构建在订单进入 risk_review 时原子落盘即时秒杀身份标记的语句 */
export function buildMarkImmediateRiskFlashSaleStatement(db: AppDatabase, orderNo: string, quantity = 1) {
  return db
    .insert(walletEvents)
    .select(
      sql`select ${balanceOrderRiskFlashSaleKey(orderNo)}, ${crypto.randomUUID()}, ${quantity}, datetime('now')
        where ${exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'risk_review')))
        )}`
    )
    .onConflictDoNothing({ target: walletEvents.eventKey });
}

/** 构建清理即时风控单秒杀身份标记的语句（支持可选附加守卫条件） */
export function buildClearImmediateRiskFlashSaleStatement(db: AppDatabase, orderNo: string, guard?: SQL) {
  return db
    .delete(walletEvents)
    .where(and(eq(walletEvents.eventKey, balanceOrderRiskFlashSaleKey(orderNo)), guard));
}

export function clearBalanceOrderStock(db: AppDatabase, orderNo: string) {
  return db.delete(walletEvents).where(
    and(
      inArray(walletEvents.eventKey, [
        balanceOrderCouponKey(orderNo),
        directOrderCouponKey(orderNo),
        balanceOrderFlashSaleKey(orderNo),
        ...stockModes.map((mode) => localStockKey(orderNo, mode)),
      ]),
      exists(
        db
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.orderNo, orderNo), sql`${orders.status} <> 'processing'`))
      )
    )
  );
}

export async function readBalanceOrderStock(db: AppDatabase, orderNo: string) {
  const row = await db
    .select({ key: walletEvents.eventKey, endSeat: walletEvents.amount })
    .from(walletEvents)
    .where(
      inArray(
        walletEvents.eventKey,
        stockModes.map((mode) => localStockKey(orderNo, mode))
      )
    )
    .get();
  if (!row) return null;
  const mode = stockModes.find((candidate) => localStockKey(orderNo, candidate) === row.key);
  return mode ? { mode, endSeat: row.endSeat } : null;
}

export async function claimBalanceOrderCoupon(
  db: AppDatabase,
  orderNo: string,
  couponId: number,
  guard: SQL
) {
  const available = and(
    eq(coupons.id, couponId),
    eq(coupons.isActive, 1),
    sql`(${coupons.maxUses} <= 0 OR ${coupons.usedCount} < ${coupons.maxUses})`
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: balanceOrderCouponKey(orderNo),
      amount: couponId,
      when: and(guard, exists(db.select({ id: coupons.id }).from(coupons).where(available))),
    },
    (owned) => [
      db
        .update(coupons)
        .set({ usedCount: sql`${coupons.usedCount} + 1` })
        .where(and(available, owned)),
    ]
  );
  return event.amount !== null;
}

/** 非余额即时单（全额推广金 / demo_instant）原子核销优惠券并写入持久化事件凭证 */
export async function claimDirectOrderCoupon(
  db: AppDatabase,
  orderNo: string,
  couponId: number
): Promise<boolean> {
  const available = and(
    eq(coupons.id, couponId),
    eq(coupons.isActive, 1),
    sql`(${coupons.maxUses} <= 0 OR ${coupons.usedCount} < ${coupons.maxUses})`
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: directOrderCouponKey(orderNo),
      amount: couponId,
      when: exists(db.select({ id: coupons.id }).from(coupons).where(available)),
    },
    (owned) => [
      db
        .update(coupons)
        .set({ usedCount: sql`${coupons.usedCount} + 1` })
        .where(and(available, owned)),
    ]
  );
  return event.amount !== null;
}

/** 回滚并清除非余额即时单已记录的优惠券核销事件（仅当事件存在时减扣，幂等防重） */
export async function rollbackDirectOrderCoupon(db: AppDatabase, orderNo: string): Promise<void> {
  const key = directOrderCouponKey(orderNo);
  const event = await readWalletEvent(db, key);
  if (!event || Number(event.amount || 0) <= 0) return;
  const hasKey = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, key))
  );
  await db.batch([
    db
      .update(coupons)
      .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
      .where(and(eq(coupons.id, Number(event.amount)), hasKey)),
    db.delete(walletEvents).where(and(eq(walletEvents.eventKey, key), sql`changes() = 1`)),
  ]);
}

/** 销量、座位和手工库存随订单断点提交。恢复使用已分配的结果。 */
export async function postBalanceOrderStock(
  db: AppDatabase,
  orderNo: string,
  input: { productId: number; quantity: number; mode: LocalStockMode; guard: SQL }
): Promise<number | null> {
  const { productId, quantity, mode, guard } = input;
  const stock = and(
    eq(products.id, productId),
    mode === 'manual' ? gte(products.manualStock, quantity) : undefined,
    mode === 'seats' ? sql`${products.seatTotal} - ${products.seatUsed} >= ${quantity}` : undefined
  );
  const endSeat = db
    .select({ n: sql`${products.seatUsed} + ${quantity}` })
    .from(products)
    .where(stock);
  const redeemed = await commitWalletEvent(
    db,
    {
      eventKey: localStockKey(orderNo, mode),
      amount: mode === 'seats' ? sql`(${endSeat})` : 1,
      when: and(guard, exists(db.select({ id: products.id }).from(products).where(stock))),
    },
    (owned) => [
      db
        .update(products)
        .set({
          salesCount: sql`${products.salesCount} + ${quantity}`,
          manualStock: mode === 'manual' ? sql`${products.manualStock} - ${quantity}` : undefined,
          seatUsed: mode === 'seats' ? sql`${products.seatUsed} + ${quantity}` : undefined,
        })
        .where(and(stock, owned)),
    ]
  );
  return redeemed.amount;
}

/** 即时订单抢占限时秒杀名额并落断点（失败或超时退单时自动回滚 flash_sale_sold） */
export async function claimImmediateOrderFlashSaleRepo(
  db: AppDatabase,
  orderNo: string,
  input: { productId: number; quantity: number; guard?: SQL }
): Promise<boolean> {
  const { productId, quantity, guard } = input;
  const quota = and(
    eq(products.id, productId),
    sql`(${products.flashSaleLimit} <= 0 OR ${products.flashSaleSold} + ${quantity} <= ${products.flashSaleLimit})`
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: balanceOrderFlashSaleKey(orderNo),
      amount: quantity,
      when: and(guard, exists(db.select({ id: products.id }).from(products).where(quota))),
    },
    (owned) => [
      db
        .update(products)
        .set({ flashSaleSold: sql`${products.flashSaleSold} + ${quantity}` })
        .where(and(quota, owned)),
    ]
  );
  return event.amount !== null;
}

/** 无钱包事件的即时单（如本地演示收银台）中止时回滚已占秒杀名额 */
export async function rollbackImmediateOrderFlashSaleRepo(
  db: AppDatabase,
  orderNo: string,
  productId: number
): Promise<void> {
  const key = balanceOrderFlashSaleKey(orderNo);
  const event = await readWalletEvent(db, key);
  if (!event || Number(event.amount || 0) <= 0) return;
  const qty = Number(event.amount);
  const hasKey = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, key))
  );
  await db.batch([
    db
      .update(products)
      .set({ flashSaleSold: sql`max(0, ${products.flashSaleSold} - ${qty})` })
      .where(and(eq(products.id, productId), hasKey)),
    db.delete(walletEvents).where(and(eq(walletEvents.eventKey, key), sql`changes() = 1`)),
  ]);
}

export function listExpiredBalanceOrders(db: AppDatabase) {
  const expiredActivity = exists(
    db
      .select({ key: walletEvents.eventKey })
      .from(walletEvents)
      .where(
        and(
          or(
            sql`${walletEvents.eventKey} = json_array('balance-order-debit', ${orders.orderNo})`,
            sql`${walletEvents.eventKey} = json_array('promo-spend', ${orders.orderNo}, ${orders.userId})`
          ),
          balanceOrderExpired
        )
      )
  );
  return db
    .select({ order: orders })
    .from(orders)
    .where(and(eq(orders.status, 'processing'), expiredActivity))
    .orderBy(asc(orders.id))
    .limit(30);
}

export function expiredBalanceOrderGuard(db: AppDatabase, orderNo: string) {
  return sql`${exists(
    db
      .select({ key: walletEvents.eventKey })
      .from(walletEvents)
      .where(
        and(
          or(
            eq(walletEvents.eventKey, orderDebitKey(orderNo)),
            sql`${walletEvents.eventKey} = json_array('promo-spend', ${orderNo}, (SELECT ${orders.userId} FROM ${orders} WHERE ${orders.orderNo} = ${orderNo}))`
          ),
          balanceOrderExpired
        )
      )
  )} and ${exists(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing')))
  )}`;
}
