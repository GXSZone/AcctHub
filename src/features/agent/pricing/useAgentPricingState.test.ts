import { describe, expect, it } from 'vitest';
import type { AgentPricingProductRow } from '../../../api/agent.api';
import { reconcilePricingDrafts } from './useAgentPricingState';

function buildPricingItems(sellPriceA: number, sellPriceB: number): AgentPricingProductRow[] {
  return [
    {
      product_id: 1,
      title: '商品 A',
      original_title: '商品 A',
      subtitle: '',
      original_subtitle: '',
      original_detail_markdown: '',
      original_risk_notice: '',
      is_listed: true,
      has_content_override: false,
      override: null,
      specs: [
        {
          spec_id: 'default',
          spec_name: '默认规格',
          main_price: 20,
          cost_price: 10,
          default_sell_price: 15,
          custom_price: null,
          effective_sell_price: sellPriceA,
          estimated_profit: sellPriceA - 10,
        },
      ],
    },
    {
      product_id: 2,
      title: '商品 B',
      original_title: '商品 B',
      subtitle: '',
      original_subtitle: '',
      original_detail_markdown: '',
      original_risk_notice: '',
      is_listed: true,
      has_content_override: false,
      override: null,
      specs: [
        {
          spec_id: 'pro',
          spec_name: '专业版',
          main_price: 40,
          cost_price: 20,
          default_sell_price: 30,
          custom_price: null,
          effective_sell_price: sellPriceB,
          estimated_profit: sellPriceB - 20,
        },
      ],
    },
  ];
}

describe('reconcilePricingDrafts 后台 refetch 防覆盖 dirty 草稿', () => {
  it('后台刷新数据时保留用户已修改但未保存的售价草稿，仅同步未改动的规格', () => {
    const lastServerPrices: Record<string, string> = {};
    const forceSyncKeys = new Set<string>();

    // 首次加载服务端价格：1:default=15, 2:pro=30
    const initialDrafts = reconcilePricingDrafts(
      {},
      lastServerPrices,
      forceSyncKeys,
      buildPricingItems(15, 30)
    );
    expect(initialDrafts).toEqual({
      '1:default': '15',
      '2:pro': '30',
    });

    // 用户编辑 1:default 为 '18.5'（形成 dirty），保持 2:pro 未修改
    const userEditedDrafts = {
      ...initialDrafts,
      '1:default': '18.5',
    };

    // 模拟后台 pricingQuery.data refetch 返回新价：1:default=16, 2:pro=35
    const afterBgRefetch = reconcilePricingDrafts(
      userEditedDrafts,
      lastServerPrices,
      forceSyncKeys,
      buildPricingItems(16, 35)
    );

    expect(afterBgRefetch['1:default']).toBe('18.5');
    expect(afterBgRefetch['2:pro']).toBe('35');
    expect(lastServerPrices['1:default']).toBe('16');
  });

  it('主动保存或批量重置加入 forceSyncKeys 后会强制同步为服务端最新价并清空标记', () => {
    const lastServerPrices: Record<string, string> = {
      '1:default': '15',
      '2:pro': '30',
    };
    const forceSyncKeys = new Set<string>(['1:default']);

    const drafts = reconcilePricingDrafts(
      { '1:default': '18.5', '2:pro': '30' },
      lastServerPrices,
      forceSyncKeys,
      buildPricingItems(19, 30)
    );

    expect(drafts['1:default']).toBe('19');
    expect(forceSyncKeys.has('1:default')).toBe(false);
  });
});
