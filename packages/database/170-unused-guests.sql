-- 只有未绑定交易、未关联会员且超过一天的临时身份可回收。建单的绑定窗口只有 30 分钟。
CREATE INDEX guest_unbound_age ON guest_receipts(created_at) WHERE request_id IS NULL AND member IS NULL;

CREATE FUNCTION purge_unused_guests() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE removed integer;
BEGIN
 IF current_setting('accthub.tenant',true) IS DISTINCT FROM 'system' THEN RETURN 0; END IF;
 WITH candidates AS (
   SELECT r.tenant,r.buyer FROM guest_receipts r JOIN accounts a USING(tenant,buyer)
   WHERE r.request_id IS NULL AND r.member IS NULL AND r.created_at < clock_timestamp()-interval '1 day'
   AND a.password_hash='receipt' AND a.role='member' AND a.email=r.buyer::text||'@guest.invalid'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.tenant=r.tenant AND c.buyer=r.buyer)
   AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.tenant=r.tenant AND p.buyer=r.buyer)
   ORDER BY r.created_at LIMIT 100 FOR UPDATE OF r,a SKIP LOCKED
 ), expired AS (
   DELETE FROM guest_receipts r USING candidates c
   WHERE r.tenant=c.tenant AND r.buyer=c.buyer AND r.request_id IS NULL AND r.member IS NULL
   RETURNING r.tenant,r.buyer
 )
 DELETE FROM accounts a USING expired e WHERE a.tenant=e.tenant AND a.buyer=e.buyer;
 GET DIAGNOSTICS removed = ROW_COUNT;
 RETURN removed;
END $$;
REVOKE ALL ON FUNCTION purge_unused_guests() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_unused_guests() TO accthub_runtime;
