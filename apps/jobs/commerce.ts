import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { dispatchRestock } from '../../packages/content/index.ts';
import { expireGroups } from '../../packages/group/index.ts';
import { dueTenants, type processNext } from '../../packages/jobs/timeline.ts';
import { expireVisits } from '../../packages/operations/desk-analysis.ts';
import { dispatchPrices } from '../../packages/operations/notifications.ts';
import { dispatchExpiry } from '../../packages/seats/index.ts';
import { runListings } from '../../packages/sites/batch.ts';
import { expireCheckouts } from '../../packages/store/checkout.ts';
import { purgeForms } from '../../packages/store/forms.ts';
import { purgeUnusedGuests } from '../../packages/store/guest-orders.ts';
import { expireBatches } from '../../packages/store/supply.ts';
import { applyDuePrices } from '../../packages/store/supply-price.ts';

export type CommerceTask = { name: string; interval: number; run: () => Promise<unknown> };
// 只注册本地业务。实际网络发送、查单及结算由部署入口绑定相应适配器。
export function commerceTasks(db: Db): CommerceTask[] {
  return [
    { name: 'checkouts', interval: 10000, run: () => expireCheckouts(db) },
    { name: 'groups', interval: 15000, run: () => expireGroups(db) },
    { name: 'listings', interval: 15000, run: () => runListings(db) },
    { name: 'supply-prices', interval: 15000, run: () => applyDuePrices(db) },
    { name: 'batch-expiry', interval: 60000, run: () => expireBatches(db) },
    { name: 'restock', interval: 15000, run: () => dispatchRestock(db) },
    { name: 'prices', interval: 30000, run: () => dispatchPrices(db) },
    { name: 'expiry', interval: 60000, run: () => dispatchExpiry(db) },
    { name: 'unused-guests', interval: 600000, run: () => purgeUnusedGuests(db) },
    { name: 'forms', interval: 600000, run: () => purgeForms(db) },
    { name: 'visits', interval: 3600000, run: () => expireVisits(db) },
  ];
}

// 按最老待办轮询店铺，每轮每店一条，轮次预算防止大店堵塞其他任务。
export async function drainTimeline(
  db: Db,
  signal: AbortSignal,
  next: (tenant: string) => ReturnType<typeof processNext>,
  budget = 64
) {
  if (signal.aborted) return 0;
  let count = 0;
  while (!signal.aborted && count < budget) {
    let progress = false;
    for (const tenant of await dueTenants(db, budget - count)) {
      if (signal.aborted) break;
      const result = await next(tenant);
      if (result !== 'empty') {
        progress = true;
        count++;
      }
      if (result === 'dead' || result === 'failed')
        console.error(JSON.stringify({ task: 'timeline', result }));
    }
    if (!progress) break;
  }
  return count;
}
