import { describe, expect, it } from 'vitest';
import { shopPath } from './shop-path';

describe('分店站内导航', () => {
  it('目录到购买、查单只携带分店标识，保留目标参数与锚点', () => {
    const from = '?shop=other-store&code=hidden&ref=referral';
    expect(shopPath('/item/sku?rebuy=1#stock', from)).toBe('/item/sku?rebuy=1&shop=other-store#stock');
    expect(shopPath('/orders', from)).toBe('/orders?shop=other-store');
    expect(shopPath('/?shop=main', from)).toBe('/?shop=main');
    expect(shopPath('/item/sku', '?shop=main')).toBe('/item/sku');
    expect(shopPath('/item/sku', '?shop=bad%20store')).toBe('/item/sku');
  });
});
