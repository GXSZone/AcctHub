-- 专款归属来自成交、采购或费用凭据。事件号只做幂等标识，不解析名称推断店铺。
ALTER TABLE ledger_entries ADD COLUMN capital_shop uuid,
 ADD CHECK(capital_shop IS NULL OR ((debit LIKE 'wallet:%')<>(credit LIKE 'wallet:%')));
GRANT INSERT(capital_shop) ON ledger_entries TO accthub_runtime;
CREATE OR REPLACE FUNCTION project_branch(entry ledger_entries) RETURNS void LANGUAGE plpgsql
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 book uuid;
 owner_key uuid;
 shop uuid;
 outflow boolean := entry.debit LIKE 'wallet:%';
BEGIN
 IF entry.tenant !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN; END IF;
 book:=entry.tenant::uuid;
 IF entry.capital_shop IS NOT NULL AND NOT EXISTS (
   SELECT FROM branches WHERE parent=book AND branch=entry.capital_shop
    AND 'wallet:'||agent=CASE WHEN outflow THEN entry.debit ELSE entry.credit END
 ) THEN RAISE EXCEPTION '专款与经营账户归属不一致' USING ERRCODE='23514',CONSTRAINT='capital_owner'; END IF;
 SELECT agent INTO owner_key FROM branches
 WHERE parent=book AND 'wallet:'||agent=CASE WHEN outflow THEN entry.debit ELSE entry.credit END
 GROUP BY agent HAVING count(*)>1;
 IF owner_key IS NULL THEN RETURN; END IF;
 shop:=entry.capital_shop;
 IF shop IS NOT NULL THEN
  INSERT INTO capital_moves(parent,agent,branch,revision,amount,event)
  VALUES(book,owner_key,shop,coalesce((SELECT revision FROM branch_capital WHERE branch=shop),0)+1,
         CASE WHEN outflow THEN -entry.cents ELSE entry.cents END,entry.event);
 ELSIF outflow AND (SELECT cents FROM ledger_balances WHERE tenant=entry.tenant AND account=entry.debit)
            <(SELECT sum(cents) FROM branch_capital WHERE parent=book AND agent=owner_key) THEN
  RAISE EXCEPTION '已分配额度不可重复使用' USING ERRCODE='23514',CONSTRAINT='ledger_wallet_nonnegative';
 END IF;
 RETURN;
END $$;
DROP FUNCTION capital_branch(uuid,uuid,text);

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
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents,capital_shop)
   VALUES(owner.parent,'fee_hold:'||ref,'wallet:'||owner.agent,'fee_pending:'||owner.agent,fee,NEW.tenant);
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION settle_shop_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE f shop_fees%ROWTYPE; dest text; req uuid; customer uuid;
BEGIN
 IF TG_TABLE_NAME='order_reversals' THEN
   SELECT buyer,request_id INTO customer,req FROM purchases WHERE tenant=NEW.tenant AND id=NEW.order_id;
   dest:='reversed';
 ELSE
   customer:=NEW.buyer; req:=NEW.request_id;
   dest:=CASE WHEN NEW.state='claimed' THEN 'earned' ELSE 'released' END;
 END IF;
 UPDATE shop_fees SET state=dest WHERE branch=NEW.tenant AND buyer=customer AND request_id=req
 AND state=CASE WHEN dest='reversed' THEN 'earned' ELSE 'held' END RETURNING * INTO f;
 IF FOUND AND f.cents>0 AND f.withheld THEN
   IF dest<>'released' THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
     SELECT tenant,event,debit,credit,cents FROM withheld_fees WHERE event='collection:'||dest||':'||f.id;
   END IF;
 ELSIF FOUND AND f.cents>0 THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents,capital_shop)
   VALUES(f.tenant,'fee_'||dest||':'||f.id,
    CASE WHEN dest='reversed' THEN 'fee_income' ELSE 'fee_pending:'||f.agent END,
    CASE WHEN dest='earned' THEN 'fee_income' ELSE 'wallet:'||f.agent END,f.cents,CASE WHEN dest<>'earned' THEN f.branch END);
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION return_partial_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE f shop_fees%ROWTYPE; amount bigint;
BEGIN
 SELECT s.* INTO f FROM purchases p JOIN shop_fees s ON (s.branch,s.buyer,s.request_id)=(p.tenant,p.buyer,p.request_id)
 WHERE p.tenant=NEW.tenant AND p.id=NEW.order_id AND s.state='earned' AND s.cents>0 FOR UPDATE OF s;
 IF NOT FOUND THEN RETURN NEW; END IF;
 SELECT div(f.cents::numeric*sum(cents),f.basis)-coalesce((SELECT sum(cents) FROM partial_fee_returns WHERE fee=f.id),0)
 INTO amount FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state='succeeded';
 IF amount>0 THEN
   INSERT INTO partial_fee_returns VALUES(f.tenant,f.id,NEW.id,amount);
   IF f.withheld THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
     SELECT tenant,event,debit,credit,cents FROM withheld_fees WHERE event='collection:partial:'||NEW.id;
     RETURN NEW;
   END IF;
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents,capital_shop)
   VALUES(f.tenant,'partial_fee:'||NEW.id,'fee_income','wallet:'||f.agent,amount,f.branch);
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION hold_partnership() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 a supply_agreements%ROWTYPE;
 item offers%ROWTYPE;
 shop uuid:=NEW.tenant; product uuid:=NEW.sku; expected bigint:=NEW.cost;
 visited uuid[]:=ARRAY[NEW.tenant]; level int:=0;
 book uuid; owner_id uuid; ref uuid; net boolean:=false;
BEGIN
 IF TG_TABLE_NAME='purchases' AND EXISTS(
   SELECT FROM checkouts h WHERE h.tenant=NEW.tenant AND h.buyer=NEW.buyer AND h.request_id=NEW.request_id
   AND h.sku=NEW.sku AND h.state='pending'
 ) THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='checkouts' THEN net:=NEW.withheld; END IF;
 LOOP
   SELECT * INTO a FROM supply_agreements WHERE retailer=shop AND sku=product FOR UPDATE;
   IF NOT FOUND THEN EXIT; END IF;
   IF TG_TABLE_NAME='purchases' THEN
     IF NEW.channel<>'store' THEN
       RAISE EXCEPTION '供货商品不可通过分销接口再次转供' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
     END IF;
   END IF;
   IF a.state<>'active' OR a.expires<=clock_timestamp() OR a.used>=a.units OR a.cents<>expected
    OR a.depth<level OR a.supplier=ANY(visited) OR NEW.price<NEW.cost OR NEW.kind<>'license'
    OR NOT NEW.instant OR NEW.warranty_days<a.warranty THEN
     RAISE EXCEPTION '授权不可用' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
   END IF;
   SELECT * INTO item FROM offers o WHERE o.tenant=a.supplier AND o.sku=a.source
    AND o.kind='license' AND o.instant AND o.published AND NOT o.restricted AND o.available>0
    AND o.variant=a.variant AND o.warranty_days>=a.warranty AND o.cost<=a.cents FOR UPDATE;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=a.supplier AND paused)
    OR EXISTS(SELECT FROM consignment_offers WHERE tenant=a.supplier AND sku=a.source)
    OR EXISTS(SELECT FROM asset_rules WHERE tenant=a.supplier AND sku=a.source) THEN
     RAISE EXCEPTION '上游规格不符或缺货' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
   END IF;
   SELECT parent,agent INTO book,owner_id FROM branches WHERE branch=shop;
   IF NOT FOUND THEN book:=shop;owner_id:=a.recipient; END IF;
   IF NOT EXISTS(SELECT FROM accounts w WHERE w.tenant=book AND w.buyer=owner_id AND NOT w.suspended
      AND w.role=CASE WHEN shop=book THEN 'admin' ELSE 'agent' END) THEN
     RAISE EXCEPTION '采购账户不可用' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
   END IF;
   UPDATE supply_agreements SET used=used+1 WHERE id=a.id;
   UPDATE offers SET available=available-1,version=version+1 WHERE tenant=a.supplier AND sku=a.source;
   INSERT INTO supply_steps(withheld,tenant,buyer,request_id,hop,agreement,supplier,source,retailer,payer,owner_id,cents,cost)
   VALUES(net AND level=0,NEW.tenant,NEW.buyer,NEW.request_id,level,a.id,a.supplier,a.source,shop,book,owner_id,a.cents,item.cost)
   RETURNING id INTO ref;
   IF level>0 OR NOT net THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents,capital_shop)
   VALUES(book,'partnership:hold:'||ref,'wallet:'||owner_id,'supply_pending:'||owner_id,a.cents,nullif(shop,book));
   END IF;
   visited:=array_append(visited,a.supplier);
   shop:=a.supplier;product:=a.source;expected:=item.cost;level:=level+1;
 END LOOP;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION settle_partnership() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE s supply_steps%ROWTYPE; complete boolean:=NEW.state='claimed';
BEGIN
 FOR s IN SELECT * FROM supply_steps WHERE tenant=NEW.tenant AND buyer=NEW.buyer
    AND request_id=NEW.request_id AND state='held' ORDER BY hop FOR UPDATE LOOP
   UPDATE supply_steps SET state=CASE WHEN complete THEN 'earned' ELSE 'released' END WHERE id=s.id;
   IF complete THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents) VALUES
      (s.payer,'partnership:pay:'||s.id,CASE WHEN s.withheld THEN 'due_to:'||s.retailer ELSE 'supply_pending:'||s.owner_id END,
       CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,s.cents),
      (s.retailer,'partnership:stock:'||s.id,'inventory',CASE WHEN s.withheld THEN 'due_from:'||s.payer ELSE 'owner_funding' END,s.cents);
     IF s.supplier<>s.payer THEN
       INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
       VALUES(s.supplier,'partnership:sale:'||s.id,'due_from:'||s.payer,'sales',s.cents);
     END IF;
     IF s.cost>0 THEN
       INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
       VALUES(s.supplier,'partnership:cost:'||s.id,'cost_of_sales','inventory',s.cost);
     END IF;
   ELSE
     UPDATE supply_agreements SET used=used-1 WHERE id=s.agreement;
     UPDATE offers SET available=available+1,version=version+1 WHERE tenant=s.supplier AND sku=s.source;
     IF NOT s.withheld THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents,capital_shop)
     VALUES(s.payer,'partnership:release:'||s.id,'supply_pending:'||s.owner_id,'wallet:'||s.owner_id,s.cents,nullif(s.retailer,s.payer));
     END IF;
   END IF;
 END LOOP;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION post_supply_refund() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 INSERT INTO ledger_entries(tenant,event,debit,credit,cents,capital_shop)
 SELECT l.tenant,l.event,l.debit,l.credit,l.cents,
   CASE WHEN l.credit='wallet:'||s.owner_id THEN nullif(s.retailer,s.payer) END
 FROM partnership_ledger l JOIN supply_steps s ON s.id=NEW.step WHERE l.event IN
 ('partnership:return:'||NEW.id,'partnership:cancel_sale:'||NEW.id,'partnership:rebate:'||NEW.id)
 ORDER BY l.tenant,l.event;
 RETURN NEW;
END $$;
