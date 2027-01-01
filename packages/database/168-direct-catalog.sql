-- 仅在当前店铺没有任何跨店库存、分店服务费或代收规则时，目录可以直接读本店库存。
-- 分店和代收规则、代销货源均受 branches 的外键约束。独立签约供货不依赖分店关系，
-- 协议终止后仍需走供货计算并返回不可售，不能只看生效中的协议。
CREATE FUNCTION direct_catalog(shop uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN current_setting('accthub.tenant',true) IN ('system',shop::text) THEN
   NOT EXISTS (SELECT FROM branches WHERE branch=shop)
   AND NOT EXISTS (SELECT FROM supply_agreements WHERE retailer=shop AND sku IS NOT NULL)
 ELSE false END
$$;
REVOKE ALL ON FUNCTION direct_catalog(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION direct_catalog(uuid) TO accthub_runtime;
