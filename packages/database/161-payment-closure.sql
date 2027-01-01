-- 未交给渠道的请求与已交给渠道的未知结果严格分开。没有明确证据的在途记录不能迁出。
ALTER TABLE checkout_payments DROP CONSTRAINT checkout_payments_state_check,
 DROP CONSTRAINT checkout_payments_check, DROP CONSTRAINT payment_attempt,
 ADD COLUMN issued_at timestamptz, ADD COLUMN closed_at timestamptz,
 ADD COLUMN closure text CHECK(closure IN ('not_issued','gateway')),
 ADD CHECK (state IN ('pending','applied','unallocated','closed')),
 ADD CHECK ((closed_at IS NULL)=(closure IS NULL) AND
   (state='closed' OR (state='unallocated' AND closed_at IS NOT NULL))=(closure IS NOT NULL)),
 ADD CHECK ((received_at IS NOT NULL)=(state IN ('applied','unallocated')) AND
   (receipt_id IS NOT NULL)=(state IN ('applied','unallocated'))),
 ADD CHECK (closure IS NULL OR (closure='not_issued')=(issued_at IS NULL));
CREATE UNIQUE INDEX payment_attempt ON checkout_payments(tenant,buyer,checkout_id,provider,method,cents) WHERE state='pending';
GRANT UPDATE(issued_at,closed_at,closure) ON checkout_payments TO accthub_runtime;

CREATE OR REPLACE FUNCTION receive_checkout_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state='closed' AND NEW.state='unallocated' AND NEW.closure=OLD.closure
    AND NEW.closed_at=OLD.closed_at AND NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at THEN RETURN NEW; END IF;
 IF OLD.state<>'pending' THEN RAISE EXCEPTION '来款已经分配'; END IF;
 IF NEW.state='pending' THEN
   IF OLD.issued_at IS NOT NULL OR NEW.issued_at IS NULL THEN RAISE EXCEPTION '支付提交凭据不可重写'; END IF;
   RETURN NEW;
 END IF;
 IF NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN RAISE EXCEPTION '支付提交凭据不可重写'; END IF;
 IF NEW.state='applied' AND NOT EXISTS(
   SELECT FROM checkouts c WHERE c.tenant=NEW.tenant AND c.buyer=NEW.buyer
   AND coalesce(c.cart_head,c.request_id)=NEW.checkout_id
   GROUP BY c.cart_head HAVING bool_and(c.state='paid') AND
    CASE WHEN c.cart_head IS NULL THEN sum(c.price-c.promo_cents)>=NEW.cents
    ELSE count(*) BETWEEN 2 AND 10 AND sum(c.price)=NEW.cents END
 ) THEN RAISE EXCEPTION '渠道实收与成交金额不一致'; END IF;
 RETURN NEW;
END $$;

-- 先锁订单再认领支付。渠道行与提交标志一起提交，外部请求在事务之后才可发出。
CREATE FUNCTION bind_payment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p checkout_payments%ROWTYPE; shop_merchant text; variant text;
BEGIN
 SELECT * INTO p FROM checkout_payments
 WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF TG_ARGV[0]='usdt' THEN shop_merchant:=NEW.network;variant:=NEW.network;
 ELSE
   shop_merchant:=NEW.merchant;
   IF TG_ARGV[0]='epay' THEN variant:=NEW.channel; ELSE variant:=''; END IF;
 END IF;
 IF p.provider<>TG_ARGV[0] OR p.method<>variant OR p.cents<>NEW.cents
    OR p.fee_policy->>'merchant' NOT IN (shop_merchant,'*')
 THEN RAISE EXCEPTION '支付渠道与收款依据不匹配' USING ERRCODE='23514',CONSTRAINT='payment_changed'; END IF;
 PERFORM 1 FROM checkouts WHERE tenant=p.tenant AND buyer=p.buyer AND request_id=p.checkout_id
    AND state='pending' AND expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION '支付预留已结束' USING ERRCODE='23514',CONSTRAINT='payment_changed'; END IF;
 SELECT * INTO STRICT p FROM checkout_payments WHERE request_id=NEW.request_id FOR UPDATE;
 IF p.state<>'pending' THEN RAISE EXCEPTION '支付请求已结束' USING ERRCODE='23514',CONSTRAINT='payment_changed'; END IF;
 IF p.issued_at IS NULL THEN
   UPDATE checkout_payments SET issued_at=clock_timestamp() WHERE request_id=NEW.request_id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bind_attempt BEFORE INSERT ON alipay_topups FOR EACH ROW EXECUTE FUNCTION bind_payment_attempt('alipay');
CREATE TRIGGER bind_attempt BEFORE INSERT ON epay_topups FOR EACH ROW EXECUTE FUNCTION bind_payment_attempt('epay');
CREATE TRIGGER bind_attempt BEFORE INSERT ON topups FOR EACH ROW EXECUTE FUNCTION bind_payment_attempt('stripe');
CREATE TRIGGER bind_attempt BEFORE INSERT ON usdt_topups FOR EACH ROW EXECUTE FUNCTION bind_payment_attempt('usdt');

CREATE FUNCTION close_payment_attempts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='checkouts' THEN
  UPDATE checkout_payments SET state='closed',closed_at=clock_timestamp(),closure='not_issued'
  WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND checkout_id=NEW.request_id AND state='pending' AND issued_at IS NULL;
 ELSE
  UPDATE checkout_payments SET state='closed',closed_at=clock_timestamp(),closure='gateway'
  WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id AND state='pending' AND issued_at IS NOT NULL;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER close_unissued AFTER UPDATE OF state ON checkouts FOR EACH ROW
 WHEN (OLD.state='pending' AND NEW.state<>'pending') EXECUTE FUNCTION close_payment_attempts();
CREATE TRIGGER alipay_closed AFTER UPDATE OF state ON alipay_topups FOR EACH ROW
 WHEN (NEW.state='closed') EXECUTE FUNCTION close_payment_attempts();
CREATE TRIGGER stripe_expired AFTER UPDATE OF state ON topups FOR EACH ROW
 WHEN (NEW.state='expired') EXECUTE FUNCTION close_payment_attempts();
CREATE TRIGGER chain_rejected AFTER UPDATE OF state ON usdt_topups FOR EACH ROW
 WHEN (NEW.state='rejected') EXECUTE FUNCTION close_payment_attempts();
DROP TRIGGER collect_paid ON checkout_payments;
CREATE TRIGGER collect_paid AFTER UPDATE OF state ON checkout_payments FOR EACH ROW
 WHEN(OLD.state IN ('pending','closed') AND NEW.state IN ('applied','unallocated')) EXECUTE FUNCTION record_collection();
