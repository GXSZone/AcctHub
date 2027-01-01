import { expect, it } from 'vitest';
import { checkoutIssue, dictionary } from './commerce-copy';

it('购买失败优先给出五语处置文案，未知结果不展示内部错误', () => {
  for (const locale of ['zh-CN', 'zh-TW', 'en', 'ko', 'ja'] as const) {
    expect(checkoutIssue(new Error('FEE_UNAVAILABLE'), locale, 'fallback')).toEqual(
      dictionary[locale].FEE_UNAVAILABLE
    );
    expect(checkoutIssue(new Error('PRICE_CHANGED'), locale, 'fallback')).toEqual(
      dictionary[locale].PRICE_CHANGED
    );
    expect(checkoutIssue(new Error('UNKNOWN_ERROR'), locale, 'fallback')).toBe('fallback');
    expect(checkoutIssue(null, locale, 'fallback')).toBe('fallback');
  }
});
