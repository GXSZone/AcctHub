import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from '../../../../../../packages/contracts/store';
import { MAX_CENTS } from '../../../../../../packages/money';
import {
  clearMatchingProof,
  createFreshCheckoutProof,
  readCheckoutProof,
  saveCheckoutProof,
} from './checkout-proof';

afterEach(() => vi.unstubAllGlobals());
it('正式结算按作用域保存请求号，恢复不复制表单、价格、卡密或终态', () => {
  const rows = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => rows.get(key),
    setItem: (k: string, v: string) => rows.set(k, v),
    removeItem: (k: string) => rows.delete(k),
  });
  const proof = createFreshCheckoutProof();
  const extra = {
    ...proof,
    guestSecret: randomUUID(),
    checkout_secret: '不要保存',
    delivery: '不保存',
    state: 'claimed',
    queryPassword: '不保存',
    expectedCents: '200',
    form: { notes: '不保存' },
  };
  saveCheckoutProof('first', extra);
  expect(JSON.parse(rows.get('first') ?? 'null')).toEqual(proof);
  expect(readCheckoutProof('first')).toEqual(proof);
  expect(readCheckoutProof('second')).toBeNull();
  clearMatchingProof('first', randomUUID());
  expect(readCheckoutProof('first')).toEqual(proof);
  clearMatchingProof('first', proof.idempotency_key.slice(4));
  expect(readCheckoutProof('first')).toBeNull();
  for (const p of [{ idempotency_key: 'ord_' }, { idempotency_key: 123 }]) {
    rows.set('first', JSON.stringify({ ...proof, ...p }));
    expect(readCheckoutProof('first')).toBeNull();
  }
  rows.set('first', '{');
  expect(readCheckoutProof('first')).toBeNull();
});
it('购买命令仅允许可冲正的正整数分', () => {
  const base = { sku: randomUUID(), requestId: randomUUID() };
  expect(command.safeParse({ ...base, expectedCents: String(MAX_CENTS) }).success).toBe(true);
  for (const expectedCents of ['0', '01', '-1', String(MAX_CENTS + 1n)])
    expect(command.safeParse({ ...base, expectedCents }).success).toBe(false);
});
