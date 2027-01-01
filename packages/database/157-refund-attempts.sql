-- 退款义务保留在原支付下。每次渠道请求有独立编号，只有终局失败才允许接续。
ALTER TABLE stripe_returns DROP CONSTRAINT stripe_returns_pkey,
 DROP CONSTRAINT stripe_returns_payment_id_key,
 ADD COLUMN attempt uuid NOT NULL PRIMARY KEY,
 ADD COLUMN previous uuid,
 ADD COLUMN sent_at timestamptz,
 ADD UNIQUE (topup,attempt),
 ADD UNIQUE NULLS NOT DISTINCT (topup,previous),
 ADD FOREIGN KEY (topup,previous) REFERENCES stripe_returns(topup,attempt),
 ADD CHECK (previous IS DISTINCT FROM attempt);
CREATE UNIQUE INDEX stripe_returns_live ON stripe_returns(topup) WHERE state<>'failed';
ALTER TABLE channel_returns DROP CONSTRAINT channel_returns_pkey,
 ADD COLUMN attempt uuid NOT NULL PRIMARY KEY,
 ADD COLUMN previous uuid,
 ADD COLUMN sent_at timestamptz,
 ADD UNIQUE (provider,topup,attempt),
 ADD UNIQUE NULLS NOT DISTINCT (provider,topup,previous),
 ADD FOREIGN KEY (provider,topup,previous) REFERENCES channel_returns(provider,topup,attempt),
 ADD CHECK (previous IS DISTINCT FROM attempt);
CREATE UNIQUE INDEX channel_returns_live ON channel_returns(provider,topup) WHERE state<>'failed';
ALTER TABLE usdt_returns DROP CONSTRAINT usdt_returns_pkey,
 ADD COLUMN attempt uuid NOT NULL PRIMARY KEY,
 ADD COLUMN previous uuid,
 ADD COLUMN sent_at timestamptz,
 ADD UNIQUE (topup,attempt),
 ADD UNIQUE NULLS NOT DISTINCT (topup,previous),
 ADD FOREIGN KEY (topup,previous) REFERENCES usdt_returns(topup,attempt),
 ADD CHECK (previous IS DISTINCT FROM attempt);
CREATE UNIQUE INDEX usdt_returns_live ON usdt_returns(topup) WHERE state<>'failed';
ALTER TABLE partial_refunds ADD COLUMN sent_at timestamptz;
GRANT UPDATE(sent_at) ON stripe_returns,channel_returns,usdt_returns,partial_refunds TO accthub_runtime;

-- 认领提交后即使响应丢失也只允许查单。发送前的中断没有认领时间，后台可以继续发送。
CREATE FUNCTION protect_refund_send() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.sent_at IS NOT NULL OR OLD.resolved_at IS NOT NULL OR NEW.sent_at IS NULL
 THEN RAISE EXCEPTION '退款发送凭据不可重写'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sent_once BEFORE UPDATE OF sent_at ON stripe_returns FOR EACH ROW EXECUTE FUNCTION protect_refund_send();
CREATE TRIGGER sent_once BEFORE UPDATE OF sent_at ON channel_returns FOR EACH ROW EXECUTE FUNCTION protect_refund_send();
CREATE TRIGGER sent_once BEFORE UPDATE OF sent_at ON usdt_returns FOR EACH ROW EXECUTE FUNCTION protect_refund_send();
CREATE TRIGGER sent_once BEFORE UPDATE OF sent_at ON partial_refunds FOR EACH ROW EXECUTE FUNCTION protect_refund_send();
CREATE TRIGGER usdt_return_terminal BEFORE UPDATE ON usdt_returns FOR EACH ROW
 WHEN(OLD.resolved_at IS NOT NULL) EXECUTE FUNCTION ledger_refuse_change();

CREATE VIEW refund_attempts WITH(security_invoker=true) AS
 SELECT tenant,buyer,actor,topup,attempt,previous,'stripe'::text AS provider,state,cents,attempts,created_at,sent_at,resolved_at FROM stripe_returns
 UNION ALL SELECT tenant,buyer,actor,topup,attempt,previous,provider,state,cents,attempts,created_at,sent_at,resolved_at FROM channel_returns
 UNION ALL SELECT tenant,buyer,actor,topup,attempt,previous,'usdt',state,cents,checks,created_at,sent_at,resolved_at FROM usdt_returns;
CREATE VIEW latest_refund_attempts WITH(security_invoker=true) AS
 SELECT a.* FROM refund_attempts a WHERE NOT EXISTS(
 SELECT FROM refund_attempts n WHERE (n.tenant,n.provider,n.topup,n.previous)=(a.tenant,a.provider,a.topup,a.attempt));
GRANT SELECT ON refund_attempts,latest_refund_attempts TO accthub_runtime;

-- 退款仍在途时不能改退钱包。写入钱包去向时一并记录该笔付款的同意人。
ALTER TABLE checkout_refunds ADD COLUMN consent_by uuid,
 ADD CHECK ((destination IS NOT DISTINCT FROM 'wallet')=(consent_by IS NOT NULL) AND (consent_by IS NULL OR consent_by=buyer));
GRANT UPDATE(consent_by) ON checkout_refunds TO accthub_runtime;
CREATE FUNCTION check_refund_destination() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE status text;
BEGIN
 SELECT state INTO status FROM latest_refund_attempts
 WHERE tenant=NEW.tenant AND provider=NEW.provider AND topup=NEW.receipt_id;
 IF (NEW.destination='wallet' AND status IS NOT NULL AND status<>'failed')
 OR (NEW.destination='channel' AND coalesce(status,'') NOT IN ('succeeded','paid'))
 THEN RAISE EXCEPTION '尚未确认退款去向'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER confirm_destination BEFORE UPDATE OF destination ON checkout_refunds
 FOR EACH ROW EXECUTE FUNCTION check_refund_destination();
