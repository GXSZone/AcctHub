import { merchants } from '../../packages/alipay/gateway.ts';
import { checkoutChannels, checkoutIds } from '../../packages/contracts/payment-policy.ts';
import { gateways as epayGateways } from '../../packages/epay/index.ts';
import { gateways as stripeGateways } from '../../packages/payments/index.ts';
import { networks } from '../../packages/usdt/index.ts';

// 仅保留已启用的租户与协议，不在每次公开目录请求时解析渠道密钥。
export function paymentDirectory() {
  return { stripe: stripeGateways(), alipay: merchants(), epay: epayGateways() };
}
export function createCheckoutMethods(gateways = paymentDirectory()) {
  const directory = new Map<string, string>();
  for (const g of gateways.stripe) directory.set(`${g.tenant}:stripe`, g.merchant);
  for (const g of gateways.alipay)
    if (g.active && !g.platform) directory.set(`${g.tenant}:alipay`, g.merchant);
  for (const g of gateways.epay) if (g.active && !g.platform) directory.set(`${g.tenant}:epay`, g.merchant);
  const chains = networks().map((n) => n.network);
  function merchant(tenant: string, provider: string, method?: string): string | undefined {
    return provider === 'usdt' ? chains.find((n) => n === method) : directory.get(`${tenant}:${provider}`);
  }
  function available(tenant: string, role = 'member'): string[] {
    return checkoutIds.filter((id) => {
      const { provider, method } = checkoutChannels[id];
      return !(role === 'admin' && provider === 'usdt') && !!merchant(tenant, provider, method || undefined);
    });
  }
  return { merchant, available };
}
