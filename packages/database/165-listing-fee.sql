-- 金额与版本来自同一份生效规则。允许范围内没有规则返回零金额和空版本，越界或商品不存在返回空记录。
DROP FUNCTION listing_fee(uuid,uuid,bigint);
CREATE FUNCTION listing_fee(shop uuid,product uuid,amount bigint,OUT cents bigint,OUT revision integer)
 RETURNS record LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(q.cents,0),(q.rule->>'revision')::integer
 FROM offers o LEFT JOIN LATERAL shop_fee_quote(o.tenant,o.sku,amount) q ON true
 WHERE o.tenant=shop AND o.sku=product AND amount>=0
 AND (current_setting('accthub.tenant',true) IN ('system',shop::text) OR
  (coalesce(current_setting('accthub.tenant',true),'')='' AND pg_has_role(session_user,(SELECT relowner FROM pg_class WHERE oid='offers'::regclass),'USAGE')))
$$;
REVOKE ALL ON FUNCTION listing_fee(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION listing_fee(uuid,uuid,bigint) TO accthub_runtime;
