import { describe, expect, it } from 'vitest';
import {
  checkoutChannels,
  checkoutIds,
  externalProviders,
  paymentProvider,
  paymentRestriction,
  tender,
} from './payment-policy.ts';

describe('支付渠道契约', () => {
  it('渠道代码、商户路由与实际支付参数双向一致', () => {
    expect(new Set(checkoutIds.map(paymentProvider))).toEqual(new Set(externalProviders));
    for (const code of checkoutIds) {
      const { provider, method } = checkoutChannels[code];
      expect(code).toBe(method ? `${provider}_${method.toLowerCase()}` : provider);
      for (const candidate of externalProviders) {
        const result = tender.safeParse({ provider: candidate, method: method || undefined, cents: '1000' });
        if (method) expect(result.success).toBe(provider === candidate);
        if (provider === candidate) expect(result.success).toBe(true);
      }
    }
  });
  it('未知渠道不能作为购物车或单品的支付方式', () => {
    expect(paymentRestriction('unknown', 500n, {})).toBe('merchant');
    expect(paymentRestriction('unknown', 500n, { cart: true })).toBe('merchant');
    expect(tender.safeParse({ provider: 'epay', cents: '1000' }).success).toBe(false);
    expect(tender.safeParse({ provider: 'usdt', method: 'alipay', cents: '1000' }).success).toBe(false);
  });
});
