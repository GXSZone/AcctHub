-- 计费规则只在数据库所有者上下文中展开。预检、资金预测与冻结共享同一优先级和舍入。
CREATE FUNCTION shop_fee_quote(shop uuid,product uuid,amount bigint)
 RETURNS TABLE(cents bigint,rule jsonb) LANGUAGE sql STABLE
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT least(amount,r.cap,r.fixed+round(amount::numeric*r.bps/10000)::bigint),to_jsonb(r)-'actor'
 FROM branches b JOIN shop_fee_rules r ON r.tenant=b.parent AND r.enabled
 LEFT JOIN shop_plans p ON p.tenant=b.parent AND p.branch=b.branch
 WHERE b.branch=shop AND (r.branch IS NULL OR r.branch=shop) AND (r.sku IS NULL OR r.sku=product)
 AND (r.plan IS NULL OR r.plan=p.plan)
 ORDER BY (r.sku IS NOT NULL) DESC,(r.branch IS NOT NULL) DESC,(r.plan IS NOT NULL) DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION shop_fee_quote(uuid,uuid,bigint) FROM PUBLIC,accthub_runtime;

CREATE OR REPLACE FUNCTION listing_fee(shop uuid,product uuid,amount bigint)
 RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce((SELECT cents FROM shop_fee_quote(shop,product,amount)),0)
 WHERE amount>=0 AND (current_setting('accthub.tenant',true) IN ('system',shop::text) OR
  (coalesce(current_setting('accthub.tenant',true),'')='' AND pg_has_role(session_user,(SELECT relowner FROM pg_class WHERE oid='offers'::regclass),'USAGE')))
 AND EXISTS(SELECT FROM offers WHERE tenant=shop AND sku=product)
$$;

-- 店券与赠金由销售店承担。以成交快照约束本店收款和平台代收，禁止亏损成交。
CREATE OR REPLACE FUNCTION hold_shop_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE owner branches%ROWTYPE; snapshot jsonb; fee bigint; base bigint; ref uuid; net boolean:=false;
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   IF NEW.channel<>'store' THEN RETURN NEW; END IF;
   IF EXISTS(SELECT FROM checkouts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id) THEN RETURN NEW; END IF;
 END IF;
 IF TG_TABLE_NAME='checkouts' THEN net:=NEW.withheld; END IF;
 SELECT * INTO owner FROM branches WHERE branch=NEW.tenant;
 IF NOT FOUND THEN RETURN NEW; END IF;
 base:=NEW.price-NEW.promo_cents;
 SELECT q.cents,q.rule INTO fee,snapshot FROM shop_fee_quote(NEW.tenant,NEW.sku,base) q;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF fee>base-NEW.cost THEN
   RAISE EXCEPTION '实付不足以覆盖供货与服务费' USING ERRCODE='23514',CONSTRAINT='negative_margin';
 END IF;
 INSERT INTO shop_fees(withheld,tenant,agent,branch,sku,buyer,request_id,basis,cents,rule,state)
 VALUES(net,owner.parent,owner.agent,NEW.tenant,NEW.sku,NEW.buyer,NEW.request_id,base,fee,snapshot,'held')
 RETURNING id INTO ref;
 IF fee>0 AND NOT net THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(owner.parent,'fee_hold:'||ref,'wallet:'||owner.agent,'fee_pending:'||owner.agent,fee);
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION standby_needed(shop uuid,product uuid,amount bigint) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT shop_capacity(b.parent,b.agent,b.branch)<coalesce(a.cents,c.cents,0)+coalesce((SELECT cents FROM shop_fee_quote(shop,product,amount)),0)
 FROM branches b JOIN offers o ON o.tenant=b.branch AND o.sku=product
 LEFT JOIN supply_agreements a ON a.retailer=b.branch AND a.sku=o.sku
 LEFT JOIN consignment_offers c ON c.tenant=shop AND c.sku=product
 WHERE b.branch=shop
$$;

-- 启用备用代收时可从已收款扣除服务费，独立收款需同时有可冻结的采购款和服务费。
CREATE OR REPLACE FUNCTION supply_capacity(shop uuid, product uuid,funded boolean) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 item offers%ROWTYPE;
 a supply_agreements%ROWTYPE;
 c consignment_offers%ROWTYPE;
 remaining integer;
 held integer;
 level integer:=0;
 book uuid; owner_id uuid; key text; capacity bigint; needed numeric;
 commitments jsonb:='{}'::jsonb;
 standby boolean; service_fee bigint:=0;
BEGIN
 IF coalesce(current_setting('accthub.tenant',true),'') NOT IN ('system',shop::text) AND (coalesce(current_setting('accthub.tenant',true),'')<>'' OR NOT pg_has_role(session_user,(SELECT relowner FROM pg_class WHERE oid='offers'::regclass),'USAGE')) THEN RETURN 0; END IF;
 SELECT * INTO item FROM offers WHERE tenant=shop AND sku=product AND published AND NOT restricted AND price>=cost;
 IF NOT FOUND THEN RETURN 0; END IF;
 remaining:=item.available;
 SELECT r.standby AND r.merchant IS NOT NULL INTO standby FROM collection_rules r
 WHERE r.branch=shop AND NOT r.inherit AND (r.sku IS NULL OR r.sku=product) ORDER BY r.sku NULLS LAST LIMIT 1;
 IF funded AND standby IS NOT TRUE THEN
   service_fee:=coalesce((SELECT cents FROM shop_fee_quote(shop,product,item.price)),0);
   IF service_fee>0 THEN
     SELECT shop_capacity(b.parent,b.agent,b.branch) INTO capacity FROM branches b WHERE b.branch=shop;
     remaining:=least(remaining,coalesce(capacity,0)/service_fee);
     IF remaining<=0 THEN RETURN 0; END IF;
   END IF;
 END IF;
 SELECT * INTO c FROM consignment_offers WHERE tenant=shop AND sku=product;
 IF FOUND THEN
   IF c.cents<>item.cost OR NOT item.instant THEN RETURN 0; END IF;
   SELECT (SELECT count(*) FROM checkouts WHERE tenant=shop AND sku=product AND state='pending')+
    (SELECT count(*) FROM consignment_orders x JOIN purchases p ON p.tenant=x.tenant AND p.id=x.order_id
     WHERE x.tenant=shop AND x.sku=product AND p.state<>'refunded') INTO held;
   SELECT * INTO item FROM offers o WHERE o.tenant=c.parent AND o.sku=c.source AND o.published AND NOT o.restricted
    AND o.kind='license' AND resale_price(o.tenant,c.agent,o.price,o.cost)=c.cents;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=c.parent AND paused) THEN RETURN 0; END IF;
   IF funded AND standby IS NOT TRUE AND c.cents>0 THEN
     capacity:=shop_capacity(c.parent,c.agent,c.tenant);
     remaining:=least(remaining,coalesce(capacity,0)/(c.cents+service_fee));
   END IF;
   RETURN greatest(0,least(remaining,c.max_units-held,item.available));
 END IF;
 LOOP
   SELECT * INTO a FROM supply_agreements WHERE retailer=item.tenant AND sku=item.sku;
   IF NOT FOUND THEN RETURN remaining; END IF;
   IF a.state<>'active' OR a.expires<=statement_timestamp() OR a.depth<level OR a.cents<>item.cost
    OR item.kind<>'license' OR NOT item.instant OR item.warranty_days<a.warranty OR item.variant<>a.variant
    THEN RETURN 0; END IF;
   SELECT b.parent,b.agent INTO book,owner_id FROM branches b WHERE b.branch=item.tenant;
   IF NOT FOUND THEN book:=item.tenant;owner_id:=a.recipient; END IF;
   IF NOT EXISTS(SELECT FROM accounts w WHERE w.tenant=book AND w.buyer=owner_id AND NOT w.suspended
     AND w.role=CASE WHEN book=item.tenant THEN 'admin' ELSE 'agent' END) THEN RETURN 0; END IF;
   IF funded AND (level>0 OR standby IS NOT TRUE) AND a.cents>0 THEN
     key:=item.tenant::text;
     needed:=coalesce((commitments->>key)::numeric,0)+a.cents+CASE WHEN level=0 THEN service_fee ELSE 0 END;
     commitments:=commitments||jsonb_build_object(key,needed);
     capacity:=shop_capacity(book,owner_id,item.tenant);
     remaining:=least(remaining,div(coalesce(capacity,0),needed));
     IF remaining<=0 THEN RETURN 0; END IF;
   END IF;
   SELECT * INTO item FROM offers o WHERE o.tenant=a.supplier AND o.sku=a.source
    AND o.kind='license' AND o.instant AND o.published AND NOT o.restricted
    AND o.variant=a.variant AND o.warranty_days>=a.warranty AND o.cost<=a.cents;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=a.supplier AND paused)
    OR EXISTS(SELECT FROM asset_rules WHERE tenant=a.supplier AND sku=a.source)
    OR EXISTS(SELECT FROM consignment_offers WHERE tenant=a.supplier AND sku=a.source) THEN RETURN 0; END IF;
   remaining:=least(remaining,item.available,a.units-a.used);
   level:=level+1;
 END LOOP;
END $$;
