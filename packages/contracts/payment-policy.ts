import { z } from 'zod';

export const externalProviders = ['stripe', 'alipay', 'epay', 'usdt'] as const;
export const collectorProviders = ['alipay', 'epay'] as const;
// 代码用于界面和恢复支付，provider 与 method 是收款凭证原值。协议变体只在这里声明一次。
export const checkoutChannels = {
  stripe: { provider: 'stripe', method: '' },
  alipay: { provider: 'alipay', method: '' },
  epay_alipay: { provider: 'epay', method: 'alipay' },
  epay_wxpay: { provider: 'epay', method: 'wxpay' },
  usdt_trc20: { provider: 'usdt', method: 'TRC20' },
  usdt_erc20: { provider: 'usdt', method: 'ERC20' },
  usdt_bep20: { provider: 'usdt', method: 'BEP20' },
} as const satisfies Record<string, { provider: (typeof externalProviders)[number]; method: string }>;
export type CheckoutChannel = keyof typeof checkoutChannels;
export const checkoutIds = Object.keys(checkoutChannels) as CheckoutChannel[];
export const channelCode = z.enum(checkoutIds);
export function paymentProvider(code: string) {
  return Object.hasOwn(checkoutChannels, code) ? checkoutChannels[code as CheckoutChannel].provider : code;
}
export const tender = z
  .strictObject({
    provider: z.enum(externalProviders),
    method: z
      .enum(
        Object.values(checkoutChannels)
          .map((entry) => entry.method)
          .filter((method) => method !== '')
      )
      .optional(),
    cents: z.string().regex(/^[1-9]\d{0,7}$/),
  })
  .refine(({ provider, method }) =>
    Object.values(checkoutChannels).some((row) => row.provider === provider && row.method === (method ?? ''))
  );
export function groupedProvider(provider: string) {
  return provider === 'stripe' || provider === 'alipay';
}

const restrictions = z.enum(['minimum', 'single', 'merchant', 'full', 'limit', 'walletOnly']);
export type Restriction = z.infer<typeof restrictions>;

// 预检和实际发起支付共用限制。收款范围、应付金额以服务端锁定的结算为准。
export function paymentRestriction(
  provider: string,
  cents: bigint,
  input: {
    cart?: boolean;
    collector?: readonly string[];
    due?: bigint;
    walletOnly?: boolean;
  }
): Restriction | null {
  if (input.walletOnly) return 'walletOnly';
  if (!externalProviders.some((p) => p === provider)) return 'merchant';
  if (input.collector && !input.collector.includes(provider)) return 'merchant';
  if (input.cart && !groupedProvider(provider)) return 'single';
  if ((input.cart || input.collector) && input.due !== undefined && input.due !== cents) return 'full';
  if (cents < 1n || cents > 99999999n) return 'limit';
  if (provider === 'stripe' && cents < 500n) return 'minimum';
  return null;
}

export const cartSelection = z
  .array(z.uuid().toLowerCase())
  .min(1)
  .max(50)
  .refine((skus) => new Set(skus).size === skus.length);
export const cartPlan = z.array(
  z.object({
    items: z
      .array(z.object({ sku: z.uuid(), price: z.string().regex(/^[1-9]\d{0,7}$/), instant: z.boolean() }))
      .min(1)
      .max(10),
    collector: z.uuid().nullable(),
    reason: z
      .enum(['form', 'supply', 'standby', 'review', 'manual', 'separate', 'limits', 'channel'])
      .nullable(),
    channels: z.array(z.object({ provider: z.enum(externalProviders), reason: restrictions.nullable() })),
  })
);
export type CartGroup = z.infer<typeof cartPlan>[number];
