import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { platformDatabase, tenantDatabase, withTenant } from '../packages/database/scope.ts';
import { refundPolicy, saveRefundPolicy } from '../packages/finance/refund-routing.ts';
import { balance, reconcile } from '../packages/ledger/index.ts';
import { channelReturn, checkChannel, type Source } from '../packages/returns/channels.ts';
import { finish } from '../packages/store/index.ts';

// 只由两边的回环测试服务调用。复用刚在页面成交的混合付款单，渠道替身明确拒绝原退。
export async function declineRefund(root: Db, payment: string) {
  const all = platformDatabase(root);
  const [row] = await all.execute<{
    tenant: string;
    buyer: string;
    order_id: string;
    id: string;
    app_id: string;
    seller_id: string;
    merchant: string;
    admin: string;
  }>(sql`
 select p.tenant,p.buyer,h.order_id,t.id,t.app_id,t.seller_id,t.merchant,a.buyer as admin
 from checkout_payments p join checkouts h on (p.tenant,p.buyer,p.checkout_id)=(h.tenant,h.buyer,h.request_id)
 join alipay_topups t on (t.tenant,t.id)=(p.tenant,p.receipt_id)
 join accounts a on a.tenant=p.tenant and a.role='admin' and not a.suspended
 where p.request_id=${payment} and p.provider='alipay' and p.state='applied' and p.cents=580 and h.price=5580`);
  assert.ok(row?.order_id);
  const { tenant, buyer } = row;
  const db = tenantDatabase(root);
  const owner = { tenant, buyer: row.admin };
  const sent = new Set<string>();
  const source: Source = {
    tenant,
    merchant: row.merchant,
    platform: row.app_id,
    payee: row.seller_id,
    provider: 'alipay',
    send: async (attempt) => sent.add(attempt.request_no),
    query: async (attempt) =>
      sent.has(attempt.request_no) ? { state: 'failed', receipt: attempt.request_no } : null,
  };
  const funds = async (consented: boolean) => {
    assert.equal(await balance(all, tenant, `wallet:${buyer}`), consented ? 5580n : 5000n);
    assert.equal(await balance(all, tenant, `return_due:${buyer}`), consented ? 0n : 580n);
    const [receipt] = await all.execute(
      sql`select destination,consent_by from checkout_refunds where tenant=${tenant} and payment=${payment}`
    );
    assert.equal(receipt?.destination, consented ? 'wallet' : null);
    assert.equal(receipt?.consent_by, consented ? buyer : null);
    assert.equal((await reconcile(all, tenant)).length, 0);
  };
  await withTenant(tenant, async () => {
    const policy = await refundPolicy(db, tenant);
    if (policy.mode !== 'manual') assert.ok(await saveRefundPolicy(db, owner, 'manual', policy.version));
    await finish(db, { tenant, buyer }, row.order_id, 'refunded');
    assert.equal(await channelReturn(db, [source], owner, row.id, '测试原路退回'), 'unknown');
    assert.equal(await checkChannel(db, source, row.id), 'failed');
    assert.equal(sent.size, 1);
  });
  await funds(false);
  return funds;
}
