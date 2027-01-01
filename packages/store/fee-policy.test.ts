import { expect, it } from 'vitest';
import { estimatedFee, feePolicy } from './fee-policy.ts';

it('合同费用先合计固定费和向上取整的比例部分，再取最低费和封顶', () => {
  const policy = {
    merchant: 'shop',
    tenant: '*',
    provider: 'alipay',
    version: 1,
    bps: 100,
    fixed: 5,
    minimum: 10,
    cap: 16,
  };
  const rule = feePolicy(JSON.stringify([policy]), 'tenant', 'alipay', 'shop');
  expect(rule).toBeDefined();
  if (!rule) throw new Error('缺少合同');
  expect(estimatedFee(100n, rule)).toBe(10n);
  expect(estimatedFee(501n, rule)).toBe(11n);
  expect(estimatedFee(10000n, rule)).toBe(16n);
  expect(feePolicy(JSON.stringify([policy]), 'tenant', 'alipay', 'other')).toBeNull();
  expect(feePolicy(JSON.stringify([{ ...policy, minimum: 20 }]), 'tenant', 'alipay', 'shop')).toBeNull();
  expect(feePolicy(JSON.stringify([policy, policy]), 'tenant', 'alipay', 'shop')).toBeNull();
  expect(feePolicy('', 'tenant', 'alipay', 'shop')).toBeNull();
});
