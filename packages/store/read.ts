import { type SQL, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { pendingCheckout } from './checkout.ts';

import { buyerPolicy, type GuestPolicy, policyFields } from './guest-policy.ts';
import type { Actor, Purchase } from './index.ts';
import { orderFields } from './promotions.ts';

function balances({ tenant, buyer }: Actor) {
  return sql`coalesce((select cents::text from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}), '0') as balance,
          greatest(0,(select cents from ledger_balances where tenant=${tenant} and account=${`promo:${buyer}`}))::text as "promoBalance",
    (select row_to_json(h) from (${pendingCheckout({ tenant, buyer })}) h limit 1) as checkout`;
}

// 公开目录和会员目录只在价格来源上不同。统计按当前店铺汇总一次，未领取的预留不算已交付。
function deliveries(tenant: SQL) {
  return sql`select sku,count(*)::int as units from purchases where tenant=${tenant} and channel='store'
   and state='claimed' group by sku`;
}
function published(tenant: SQL, buyer?: string) {
  const price = buyer ? sql`retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps)` : sql`o.price`;
  // 每个店只判定一次。分店及供货商品仍使用与付款前相同的收款和资金限制。
  return sql`with mode as materialized (select direct_catalog(${tenant}) as direct)
  select o.sku,o.kind,o.title,case when mode.direct then null else collection_target(o.tenant,o.sku,${price}) end as collector,
  coalesce((select jsonb_array_length(f.fields)>0 from purchase_forms f where f.tenant=o.tenant and f.sku=o.sku order by f.revision desc limit 1),false) as "hasForm",
  ${price}::text as price,o.price::text as retail,o.category,o.tags,o.subtitle,o.summary,o.risk_notice as "riskNotice",o.description,o.cover,o.translations,
  o.family,o.variant,o.featured,o.priority,o.instant,o.warranty_days as "warrantyDays",o.service_days as "serviceDays",
  case when mode.direct then o.available else saleable_stock(o.tenant,o.sku) end as available,coalesce(d.units,0) as "salesCount"
 from offers o cross join mode left join sold d using(sku)
 where o.published and o.price>=o.cost and not o.restricted and o.tenant=${tenant} order by o.featured desc,o.priority,o.title,o.sku`;
}

const storefrontFields = sql`coalesce((select presentation from storefront_preferences where tenant=t.tenant),'{}'::jsonb) as presentation,
  (select sections from shop_navigation where tenant=t.tenant) as sections,slug,brand,announcement,theme,
  seo_title as "seoTitle",seo_description as "seoDescription",paused,
  coalesce((with sold as (${deliveries(sql`t.tenant`)}) select json_agg(visible) from (${published(sql`t.tenant`)}) visible),'[]') as offers`;

export async function storefront(db: PostgresJsDatabase, slug: string) {
  const [row] = await db.execute(sql`select ${storefrontFields} from tenants t where slug=${slug}`);
  return row;
}

// 在同一只读事务内读取可见商品和实际可用渠道。策略、身份和商户字段不直接返回浏览器。
export async function guestCatalog(
  db: PostgresJsDatabase,
  slug: string,
  methods: (tenant: string, tx: PostgresJsDatabase) => Promise<string[]>
) {
  return db.transaction(
    async (tx) => {
      const [row] = await tx.execute<{ policy: GuestPolicy }>(sql`
  select ${storefrontFields},
         (select row_to_json(p) from (select t.tenant,${policyFields(false)}) p) as policy
  from tenants t left join guest_settings g using(tenant) where t.slug=${slug}`);
      if (!row) return;
      const { policy, ...shop } = row;
      return { ...shop, ...(await buyerPolicy(policy, (tenant) => methods(tenant, tx))) };
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' }
  );
}

function products({ tenant, buyer }: Actor) {
  // 普通商品和选号共用本店销量，避免同一响应重复扫描购买历史。
  const offers = published(sql`${tenant}::uuid`, buyer);

  return sql`with sold as materialized (${deliveries(sql`${tenant}::uuid`)})
    select coalesce((select jsonb_agg(jsonb_build_object('sku',o.sku,'kind','card','title',o.title,'price',o.price::text,
            'salesCount',coalesce(d.units,0),'warrantyDays',o.warranty_days,'available',(select count(*) from (select 1 from sellable_cards c where c.tenant=o.tenant and c.sku=o.sku limit 100) stock))
            order by r.created_at desc,r.id)
            from pricing_rules r join offers o using(tenant,sku) left join sold d using(sku)
            where r.tenant=${tenant} and r.retired_at is null and r.mode='pick' and o.published and o.restricted and o.price>=o.cost),'[]'::jsonb) as selections,
    coalesce((select json_agg(o) from (${offers}) o),'[]') as offers`;
}

// 身份摘要不受目录、历史订单或可售库存查询影响。
export async function sessionSummary(db: PostgresJsDatabase, actor: Actor) {
  const [summary] = await db.execute(sql`select ${balances(actor)}`);
  return summary;
}

export async function memberCatalog(
  db: PostgresJsDatabase,
  actor: Actor,
  methods: (tx: PostgresJsDatabase) => Promise<string[]>
) {
  return db.transaction(
    async (tx) => {
      const [catalog] = await tx.execute(sql`select t.slug,t.brand,t.announcement,
 (select sections from shop_navigation where tenant=t.tenant) as sections,
 coalesce((select presentation from storefront_preferences where tenant=t.tenant),'{}'::jsonb) as presentation,
 items.offers,items.selections from tenants t cross join (${products(actor)}) items where t.tenant=${actor.tenant}`);
      return { ...catalog, methods: await methods(tx) };
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' }
  );
}

export async function snapshot(db: PostgresJsDatabase, { tenant, buyer }: Actor) {
  // 同一条语句共享读快照，按原排序聚合，避免逐行传输和额外事务往返。
  const orders = sql`select ${orderFields} from purchases where channel='store' and tenant=${tenant} and buyer=${buyer} order by (state='reserved') desc,created_at desc,id desc limit 100`;
  const [result] = await db.execute<{
    balance: string;
    promoBalance: string;
    due: number;
    selections: { sku: string; kind: 'card'; title: string; price: string; available: number }[];
    offers: { sku: string; title: string; price: string; available: number }[];
    orders: Purchase[];
    checkout: Record<string, unknown> | null;
  }>(sql`select ${balances({ tenant, buyer })},items.offers,items.selections,
          (select count(*)::int from seat_terms s join purchases p on p.tenant=s.tenant and p.id=s.order_id
            where s.tenant=${tenant} and p.buyer=${buyer} and p.channel='store' and p.state='claimed'
            and s.expires_at>now() and s.expires_at<=now()+interval '7 days'
            and not exists(select 1 from order_reversals r where r.tenant=s.tenant and r.order_id=s.order_id)) as due,
    coalesce((select json_agg(p) from (${orders}) p),'[]') as orders from (${products({ tenant, buyer })}) items`);
  return result;
}
