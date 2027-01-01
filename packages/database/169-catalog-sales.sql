-- 目录只统计本店商城已领取的件数。按商品连续存放索引项，避免按时间扫描后回表过滤渠道。
CREATE INDEX catalog_sales ON purchases(tenant,sku) WHERE channel='store' AND state='claimed';
