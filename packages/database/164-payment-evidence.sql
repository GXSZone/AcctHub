-- 通配仅用于选择配置。入账依据必须落到具体商户，不能因后续切换去猜原收款方。
ALTER TABLE checkout_payments ADD CONSTRAINT concrete_payment_merchant
 CHECK (coalesce(fee_policy->>'merchant','') ~ '^[A-Za-z0-9_-]{1,80}$');

-- 首次尝试使用原收款编号，重试需引用上一笔。终结时必须已有派发记录。
ALTER TABLE stripe_returns
 ADD CONSTRAINT stripe_refund_chain CHECK ((previous IS NULL)=(attempt=topup)),
 ADD CONSTRAINT stripe_refund_evidence CHECK (state='unknown' OR sent_at IS NOT NULL);
ALTER TABLE channel_returns
 ADD CONSTRAINT channel_refund_chain CHECK ((previous IS NULL)=(attempt=topup)),
 ADD CONSTRAINT channel_refund_evidence CHECK (resolved_at IS NULL OR sent_at IS NOT NULL);
ALTER TABLE usdt_returns
 ADD CONSTRAINT usdt_refund_chain CHECK ((previous IS NULL)=(attempt=topup)),
 ADD CONSTRAINT usdt_refund_evidence CHECK (resolved_at IS NULL OR sent_at IS NOT NULL);
ALTER TABLE partial_refunds
 ADD CONSTRAINT partial_refund_evidence CHECK (channel=0 OR resolved_at IS NULL OR sent_at IS NOT NULL);
