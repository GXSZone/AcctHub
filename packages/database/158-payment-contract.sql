-- 成交时固化合同、实际收款商户与交付审核版本，原始费率永不随新合同回写。
ALTER TABLE checkout_payments
 ADD COLUMN fee_policy jsonb NOT NULL,
 ADD COLUMN review_version integer NOT NULL CHECK(review_version>=0),
 ADD CHECK (jsonb_typeof(fee_policy)='object' AND fee_policy ?& array['tenant','provider','merchant','version','bps']
   AND fee_policy->>'provider'=provider AND fee_policy->>'tenant'=tenant::text);
CREATE INDEX payment_budget ON checkout_payments(tenant,provider,(fee_policy->>'merchant'),((fee_policy->>'version')::int))
 WHERE receipt_id IS NOT NULL;

-- 账单核销成功与费用超支是不同事实。导入方只写一次实际费用，风险读取原支付快照。
CREATE VIEW fee_overruns WITH(security_invoker=true) AS
 SELECT p.tenant,p.provider,p.request_id,p.fee_policy->>'merchant' AS merchant,
   (p.fee_policy->>'version')::int AS version,p.estimated_fee,f.cents AS actual,f.created_at
 FROM processing_fees f JOIN checkout_payments p
  ON (p.tenant,p.provider,p.receipt_id)=(f.tenant,f.channel,f.topup)
 WHERE f.kind='payment' AND f.cents>p.estimated_fee;
GRANT SELECT ON fee_overruns TO accthub_runtime;
