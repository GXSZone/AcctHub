import { useQuery } from '@tanstack/react-query';
import { ordersApi } from '../api/orders.api';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import { queryKeys } from './query-keys';

export type PaymentIntentQueryData = {
  locked?: false;
  intent: PaymentIntentInfo;
  order?: OrderRecord | null;
  balance?: number;
} | null;

export function isWalletRechargeAwaitingCredit(intent: PaymentIntentInfo) {
  return (
    intent.biz_type === 'wallet_recharge' && intent.status === 'paid' && intent.fulfill_status !== 'done'
  );
}

export function hasDeliveredOrder(order?: OrderRecord | null): boolean {
  return Boolean(order?.status === 'delivered' && order.delivered_payload && !order.locked);
}

export function hasTerminalOrderFailure(order?: OrderRecord | null): boolean {
  return [
    'cancelled',
    'closed',
    'expired',
    'failed',
    'fulfillment_failed',
    'refunded',
    'risk_review',
  ].includes(order?.status ?? '');
}

export function isOrderAwaitingDelivery(intent: PaymentIntentInfo, order?: OrderRecord | null) {
  return (
    intent.biz_type === 'order' &&
    intent.status === 'paid' &&
    intent.fulfill_status !== 'failed' &&
    !hasDeliveredOrder(order) &&
    !hasTerminalOrderFailure(order)
  );
}

/** 计算支付单轮询间隔：发生错误、凭据锁定（null）或进入终态时立即停止轮询 */
export function resolvePaymentPollInterval(
  status: 'pending' | 'error' | 'success',
  data: PaymentIntentQueryData | undefined
): number | false {
  if (status === 'error' || !data) {
    return false;
  }
  const intent = data.intent;
  return intent &&
    (intent.status === 'pending' ||
      isWalletRechargeAwaitingCredit(intent) ||
      isOrderAwaitingDelivery(intent, data.order))
    ? 3000
    : false;
}

export function usePaymentIntentQuery(initial: PaymentIntentInfo | null) {
  return useQuery({
    queryKey: queryKeys.paymentIntent(initial?.intent_no, initial?.view_token),
    enabled: !!initial,
    queryFn: () => ordersApi.getPaymentIntent(initial?.intent_no ?? '', initial?.view_token),
    refetchInterval: (query) => resolvePaymentPollInterval(query.state.status, query.state.data),
  });
}
