-- 店铺自己的副标题、摘要和购买提示独立于商品规格及供货方正文。
ALTER TABLE offers
 ADD COLUMN subtitle text NOT NULL DEFAULT '' CHECK (length(subtitle)<=160),
 ADD COLUMN summary text NOT NULL DEFAULT '' CHECK (length(summary)<=600),
 ADD COLUMN risk_notice text NOT NULL DEFAULT '' CHECK (length(risk_notice)<=600);

-- 纳入原有的重要资料审核，审核快照与买家看到同一内容。
DROP TRIGGER review_offer ON offers;
CREATE OR REPLACE FUNCTION enforce_listing_review() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 parent_id uuid;
 rule text;
 changed boolean := false;
BEGIN
 SELECT b.parent INTO parent_id FROM branches b WHERE b.branch=NEW.tenant;
 IF NOT FOUND THEN
   NEW.listing_state := CASE WHEN NEW.published THEN 'approved' ELSE 'draft' END;
   RETURN NEW;
 END IF;
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('listing:'||NEW.tenant::text,0));
 SELECT CASE WHEN a.suspended OR NOT coalesce(c.allow_private,true)
     OR NOT coalesce((p.rules->>'saas_allow_private_products_global')::boolean,true)
   THEN 'blocked' ELSE coalesce(r.mode,'first') END INTO rule
 FROM branches b JOIN accounts a ON (a.tenant,a.buyer)=(b.parent,b.agent)
 LEFT JOIN branch_controls c ON (c.tenant,c.buyer)=(b.parent,b.agent)
 LEFT JOIN branch_policy p ON p.tenant=b.parent
 LEFT JOIN listing_policies r ON r.branch=b.branch WHERE b.branch=NEW.tenant;
 IF TG_OP='INSERT' THEN
   NEW.listing_state := 'draft';
   NEW.listing_revision := 1;
 ELSE
   changed := ROW(NEW.cover,NEW.subtitle,NEW.summary,NEW.risk_notice,NEW.title,NEW.price,NEW.description,NEW.category,NEW.tags,NEW.family,NEW.variant,NEW.kind,
     NEW.warranty_days,NEW.service_days,NEW.instant,NEW.translations,NEW.member_bps,NEW.restricted)
     IS DISTINCT FROM ROW(OLD.cover,OLD.subtitle,OLD.summary,OLD.risk_notice,OLD.title,OLD.price,OLD.description,OLD.category,OLD.tags,OLD.family,OLD.variant,OLD.kind,
     OLD.warranty_days,OLD.service_days,OLD.instant,OLD.translations,OLD.member_bps,OLD.restricted);
   NEW.listing_revision := OLD.listing_revision+1;
   IF NEW.listing_state<>OLD.listing_state THEN
     IF changed OR OLD.listing_state<>'pending' OR NEW.listing_state NOT IN ('approved','rejected')
       OR current_setting('accthub.tenant',true) IS DISTINCT FROM 'system'
       OR NOT EXISTS(SELECT FROM listing_decisions WHERE tenant=parent_id AND branch=NEW.tenant
         AND sku=NEW.sku AND revision=OLD.listing_revision AND approved=(NEW.listing_state='approved')) THEN
       RAISE EXCEPTION 'invalid listing decision';
     END IF;
     IF NEW.listing_state='rejected' THEN NEW.published := false; RETURN NEW; END IF;
   ELSIF changed AND rule='material' AND OLD.listing_state='approved' THEN
     NEW.listing_state := 'draft';
   END IF;
 END IF;
 IF NEW.archived_at IS NOT NULL THEN
   NEW.published := false;
   NEW.listing_state := 'draft';
 ELSIF NEW.published THEN
   IF rule='blocked' THEN
     NEW.published := false;
     NEW.listing_state := 'blocked';
   ELSIF NEW.listing_state='approved' OR rule='auto' THEN
     NEW.listing_state := 'approved';
   ELSE
     NEW.published := false;
     NEW.listing_state := 'pending';
   END IF;
 ELSIF NEW.listing_state='pending' AND NOT changed THEN
   NEW.listing_state := 'draft';
 END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION enforce_listing_review() FROM PUBLIC;
CREATE TRIGGER review_offer BEFORE INSERT OR UPDATE OF published,cover,subtitle,summary,risk_notice,title,price,description,category,tags,
 family,variant,kind,warranty_days,service_days,instant,translations,member_bps,restricted,archived_at,
 listing_state,listing_revision ON offers FOR EACH ROW EXECUTE FUNCTION enforce_listing_review();
