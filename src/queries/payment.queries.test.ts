import { describe, expect, it } from 'vitest';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import {
  hasDeliveredOrder,
  hasTerminalOrderFailure,
  isOrderAwaitingDelivery,
  isWalletRechargeAwaitingCredit,
  resolvePaymentPollInterval,
} from './payment.queries';

const baseIntent: PaymentIntentInfo = {
  intent_no: 'PAY202611300001',
  biz_type: 'order',
  provider: 'epay',
  currency: 'CNY',
  amount_cny: 49,
  pay_amount: 49,
  pay_url: 'https://pay.example.com/checkout',
  qr_content: '',
  status: 'pending',
  fulfill_status: 'pending',
  expires_at: '2026-11-30T12:00:00Z',
};

describe('payment.queries 轮询与终态判定', () => {
  it('hasTerminalOrderFailure 将 cancelled、risk_review 与其他终态视为不可继续自动交付状态', () => {
    for (const status of [
      'cancelled',
      'closed',
      'expired',
      'failed',
      'fulfillment_failed',
      'refunded',
      'risk_review',
    ]) {
      expect(hasTerminalOrderFailure({ status } as OrderRecord)).toBe(true);
    }
    for (const status of ['pending_payment', 'paid', 'upstream_pending', 'delivered']) {
      expect(hasTerminalOrderFailure({ status } as OrderRecord)).toBe(false);
    }
  });

  it('订单处于 risk_review/cancelled 或支付单 fulfill_status 为 failed 时停止判定为等待自动交付', () => {
    const paidIntent: PaymentIntentInfo = { ...baseIntent, status: 'paid', fulfill_status: 'pending' };
    expect(isOrderAwaitingDelivery(paidIntent, { status: 'risk_review' } as OrderRecord)).toBe(false);
    expect(isOrderAwaitingDelivery(paidIntent, { status: 'cancelled' } as OrderRecord)).toBe(false);
    expect(isOrderAwaitingDelivery(paidIntent, { status: 'upstream_pending' } as OrderRecord)).toBe(true);

    const failedFulfillIntent: PaymentIntentInfo = {
      ...baseIntent,
      status: 'paid',
      fulfill_status: 'failed',
    };
    for (const order of [
      { status: 'pending_payment' } as OrderRecord,
      { status: 'paid' } as OrderRecord,
      { status: 'upstream_pending' } as OrderRecord,
      null,
    ]) {
      expect(isOrderAwaitingDelivery(failedFulfillIntent, order)).toBe(false);
      expect(
        resolvePaymentPollInterval('success', {
          intent: failedFulfillIntent,
          order,
        })
      ).toBe(false);
    }
  });

  it('resolvePaymentPollInterval 在接口错误或 locked 返回 null 时立即停止轮询', () => {
    expect(
      resolvePaymentPollInterval('error', {
        intent: baseIntent,
        order: null,
      })
    ).toBe(false);

    // ordersApi.getPaymentIntent 在 result.locked === true 时返回 null
    expect(resolvePaymentPollInterval('success', null)).toBe(false);
    expect(resolvePaymentPollInterval('pending', undefined)).toBe(false);
  });

  it('resolvePaymentPollInterval 仅在 pending 或已付款待入账/待交付时返回 3000ms，终态返回 false', () => {
    expect(
      resolvePaymentPollInterval('success', {
        intent: baseIntent,
        order: null,
      })
    ).toBe(3000);

    // 钱包充值已付款但未完成入账继续轮询；入账 done 后停止
    const walletPaid: PaymentIntentInfo = {
      ...baseIntent,
      biz_type: 'wallet_recharge',
      status: 'paid',
      fulfill_status: 'processing',
    };
    expect(isWalletRechargeAwaitingCredit(walletPaid)).toBe(true);
    expect(resolvePaymentPollInterval('success', { intent: walletPaid })).toBe(3000);
    expect(
      resolvePaymentPollInterval('success', {
        intent: { ...walletPaid, fulfill_status: 'done' },
      })
    ).toBe(false);

    // 订单已付款但触发风控挂单（risk_review）或处于 cancelled 终态，立即停止轮询
    const orderPaid: PaymentIntentInfo = {
      ...baseIntent,
      biz_type: 'order',
      status: 'paid',
      fulfill_status: 'pending',
    };
    for (const terminalStatus of ['risk_review', 'cancelled']) {
      expect(
        resolvePaymentPollInterval('success', {
          intent: orderPaid,
          order: { status: terminalStatus, delivered_payload: '' } as OrderRecord,
        })
      ).toBe(false);
    }

    // 订单交付成功后停止轮询
    const deliveredOrder = { status: 'delivered', delivered_payload: 'CARD-1234' } as OrderRecord;
    expect(hasDeliveredOrder(deliveredOrder)).toBe(true);
    expect(
      resolvePaymentPollInterval('success', {
        intent: { ...orderPaid, fulfill_status: 'done' },
        order: deliveredOrder,
      })
    ).toBe(false);
  });
});
