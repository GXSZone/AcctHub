import assert from 'node:assert/strict';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Merchant } from '../packages/alipay/index.ts';
import { formatCny } from '../packages/money/index.ts';

// 与网页和商城 API 使用不同端口。仅提供隔离测试中的预下单、查单和退款回执。
export async function localGateway(tenant: string) {
  const receipts = new Map<string, { trade_no: string; total_amount: string; paid: boolean }>();
  const refunds = new Map<string, { refund_amount: string; out_trade_no: string }>();
  const api = new Hono();
  api.post('/*', async (c) => {
    const data = z.record(z.string(), z.string()).parse(await c.req.json());
    const id = z.uuid().parse(data.out_trade_no);
    if (c.req.path === '/precreate') {
      assert.equal(receipts.has(id), false);
      receipts.set(id, {
        trade_no: String(1000000000000 + receipts.size),
        total_amount: data.total_amount,
        paid: false,
      });
      return c.json({ out_trade_no: id, qr_code: `https://qr.alipay.com/${id}` });
    }
    const row = receipts.get(id);
    if (!row) return c.notFound();
    if (c.req.path === '/query')
      return c.json({
        out_trade_no: id,
        trade_no: row.trade_no,
        total_amount: row.total_amount,
        trade_status: row.paid ? 'TRADE_SUCCESS' : 'WAIT_BUYER_PAY',
      });
    if (!row.paid || row.trade_no !== data.trade_no) return c.notFound();
    const key = z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .parse(data.out_request_no);
    if (c.req.path === '/refund') {
      assert.equal(refunds.has(key), false);
      refunds.set(key, { out_trade_no: id, refund_amount: data.refund_amount });
      return c.json({ ok: true });
    }
    const response = refunds.get(key);
    if (c.req.path !== '/fastpay/refund/query' || !response || response.out_trade_no !== id)
      return c.notFound();
    return c.json({
      ...response,
      out_request_no: key,
      trade_no: row.trade_no,
      total_amount: row.total_amount,
      refund_status: 'REFUND_SUCCESS',
    });
  });
  const server = serve({ fetch: api.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const merchant: Merchant = {
    tenant,
    merchant: 'trade',
    active: true,
    origin,
    app: '2027000000000001',
    seller: '2088000000000001',
    verify: () => false,
    call: async (method, body) => {
      const response = await fetch(`${origin}/${method}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
  return {
    merchant,
    pay(id: string, cents: string) {
      const row = receipts.get(id);
      assert.ok(row);
      assert.equal(row.total_amount, formatCny(BigInt(cents)));
      row.paid = true;
    },
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}
