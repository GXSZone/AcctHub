-- 退出来源与入库人无关。到期属于系统动作，不能伪造管理员或上游操作人。
ALTER TABLE inventory_batches DROP CONSTRAINT inventory_batches_check2,
 ADD COLUMN close_source text CHECK(close_source IN ('manual','expiry')),
 ADD COLUMN expiry_failures integer NOT NULL DEFAULT 0 CHECK(expiry_failures>=0),
 ADD COLUMN next_expiry_check timestamptz,
 ADD CHECK ((closed_at IS NULL)=(close_source IS NULL) AND (closed_at IS NULL)=(reason IS NULL)
  AND (closed_at IS NULL)=(withdrawn IS NULL)
  AND ((close_source IS NOT DISTINCT FROM 'manual')=(closed_by IS NOT NULL))
  AND (close_source IS DISTINCT FROM 'expiry' OR (expires_at IS NOT NULL AND closed_at>=expires_at)));
GRANT UPDATE(close_source,expiry_failures,next_expiry_check) ON inventory_batches TO accthub_runtime;

ALTER TABLE catalog_changes ALTER COLUMN actor DROP NOT NULL,
 ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','expiry')),
 ADD CHECK ((source='expiry')=(actor IS NULL) AND (source<>'expiry' OR after_change ? 'batch'));
