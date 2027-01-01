-- 收银台补记与真实浏览分别计数。遇到迟到的真实浏览只补充证据，不覆盖首触时间和来源。
ALTER TABLE product_visits ADD COLUMN observed boolean NOT NULL DEFAULT true;
GRANT UPDATE(observed) ON product_visits TO accthub_runtime;
-- 直接下单或异步浏览迟到时，在订单事务内建立首触，不增加商品浏览次数。
CREATE OR REPLACE FUNCTION attribute_start() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE visitor uuid:=nullif(current_setting('accthub.visit',true),'')::uuid;
BEGIN
 IF visitor IS NULL THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='purchases' THEN
   IF EXISTS(SELECT FROM checkouts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id) THEN RETURN NEW; END IF;
 END IF;
 INSERT INTO product_visits(tenant,visit,sku,source,observed)
 VALUES(NEW.tenant,visitor,NEW.sku,coalesce(nullif(current_setting('accthub.visit_source',true),''),'direct'),false)
 ON CONFLICT DO NOTHING;
 INSERT INTO visit_starts(tenant,visit,sku,buyer,request_id)
 SELECT tenant,visit,sku,NEW.buyer,NEW.request_id FROM product_visits
 WHERE tenant=NEW.tenant AND sku=NEW.sku AND visit=visitor AND first_seen>=clock_timestamp()-interval '30 minutes'
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
