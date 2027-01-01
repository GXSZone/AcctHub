-- 原授权冲正、部分退款与管理端共用同一份未结续费定义，保持调用方店铺范围。
CREATE VIEW active_asset_renewals WITH (security_invoker=true) AS
 SELECT n.tenant,n.source,n.order_id,p.created_at
 FROM asset_renewals n JOIN purchases p ON p.tenant=n.tenant AND p.id=n.order_id
 WHERE p.state<>'refunded'
 AND NOT EXISTS(SELECT FROM order_reversals r WHERE r.tenant=n.tenant AND r.order_id=n.order_id);
GRANT SELECT ON active_asset_renewals TO accthub_runtime;

CREATE OR REPLACE FUNCTION protect_subscription() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM active_asset_renewals WHERE tenant=NEW.tenant AND source=NEW.order_id)
 THEN RAISE EXCEPTION '请先处理关联续费订单' USING ERRCODE='23514',CONSTRAINT='renewal_active'; END IF;
 RETURN NEW;
END $$;
