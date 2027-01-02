/**
 * 商品结账台下半区：支付通道选择、优惠券核销、透明费用明细与缺货登记/提交按钮
 */

import { Check, Coins, CreditCard, Loader2, LogIn, QrCode, Sparkles, Tag, Wallet, Zap } from 'lucide-react';
import { lazy, memo, Suspense } from 'react';

const LazyProductRestockBox = lazy(() =>
  import('./ProductRestockBox').then((m) => ({ default: m.ProductRestockBox }))
);

import type { Restriction } from '../../../../../../packages/contracts/payment-policy';
import { fmt, useI18n } from '../../i18n';
import { cartText } from '../../i18n/cart';
import { fundsText } from '../../i18n/funds';
import { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { useDisplayCurrency } from '../../lib/currency';
import type { AgentTierInfo, PaymentMethod, UserProfile } from '../../types';

interface ProductPaymentSectionProps {
  availablePayments: PaymentMethod[];
  blockedPayments: { name: string; reason: Restriction }[];
  paymentMethod: string;
  walletOption?: React.ReactNode;
  user: UserProfile | null;
  agentTier?: AgentTierInfo | null;
  couponInput: string;
  appliedCoupon: { code: string; name: string; discount_amount: number } | null;
  couponError: string;
  validatingCoupon: boolean;
  retailUnitPrice: number;
  quantity: number;
  itemSavings: number;
  couponOff: number;
  selectionCharge: number;
  walletUsed: number;
  promoUsedPreview?: number;
  totalAmount: number;
  paymentFeeRatePct?: number;
  paymentFeeAmount?: number;
  payableWithFee?: number;
  balanceInsufficient: boolean;
  submitError: string;
  guestRequiresLogin?: boolean;
  guestLoginReason?: string;
  activeSpecStock: number;
  restockEmail: string;
  restockDoneMsg: string;
  restockLoading: boolean;
  submitting: boolean;
  blocked: boolean;
  onSelectPayment: (id: string) => void;
  onOpenAuth: () => void;
  onCouponInputChange: (val: string) => void;
  onApplyCoupon: () => void;
  onRestockEmailChange: (val: string) => void;
  onRestockSubscribe: () => void;
}

export const ProductPaymentSection = memo(function ProductPaymentSection({
  availablePayments,
  blockedPayments,
  paymentMethod,
  walletOption,
  user,
  agentTier,
  couponInput,
  appliedCoupon,
  couponError,
  validatingCoupon,
  retailUnitPrice,
  quantity,
  itemSavings,
  couponOff,
  selectionCharge,
  walletUsed,
  promoUsedPreview = 0,
  totalAmount,
  paymentFeeRatePct = 0,
  paymentFeeAmount = 0,
  payableWithFee,
  balanceInsufficient,
  submitError,
  guestRequiresLogin = false,
  guestLoginReason,
  activeSpecStock,
  restockEmail,
  restockDoneMsg,
  restockLoading,
  submitting,
  blocked,
  onSelectPayment,
  onOpenAuth,
  onCouponInputChange,
  onApplyCoupon,
  onRestockEmailChange,
  onRestockSubscribe,
}: ProductPaymentSectionProps) {
  const sf = useStorefrontI18n();
  const { locale } = useI18n();
  const reasons = cartText[locale];
  const rf = useRiskControlI18n();
  const { formatMoneyFixed } = useDisplayCurrency();
  const finalPayAmount = payableWithFee ?? totalAmount;
  const externalAmount = Math.max(0, Math.round((finalPayAmount - walletUsed) * 100) / 100);
  return (
    <>
      <fieldset className="border-0 p-0 min-w-0" aria-label={sf.paymentMethodTitle}>
        <div className="text-xs font-semibold mb-2.5">{sf.paymentMethodTitle}</div>
        {!availablePayments.length && !guestRequiresLogin && (
          <p role="status" className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            {sf.checkoutNoPayment}
          </p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {availablePayments.map((pm, idx) => {
            const isBalance = pm.id === 'balance';
            const active = paymentMethod === pm.id;
            const channelName = isBalance ? sf.payBalanceName : pm.name.replace(/（.*?）/g, '').trim();
            return (
              <button
                key={pm.id}
                type="button"
                onClick={() => {
                  if (isBalance && !user) onOpenAuth();
                  else onSelectPayment(pm.id);
                }}
                onKeyDown={(e) => {
                  if (
                    !['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(e.key) ||
                    availablePayments.length <= 1
                  ) {
                    return;
                  }
                  e.preventDefault();
                  const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
                  const nextIdx = (idx + delta + availablePayments.length) % availablePayments.length;
                  const nextPm = availablePayments[nextIdx];
                  if (nextPm.id !== 'balance' || user) {
                    onSelectPayment(nextPm.id);
                  }
                  const buttons =
                    e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button');
                  buttons?.[nextIdx]?.focus();
                }}
                aria-pressed={active}
                data-payment-method={pm.id}
                className="group min-w-0 px-3 py-3 rounded-xl border text-left cursor-pointer transition-colors flex items-center justify-between gap-2"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  boxShadow: active ? '0 0 0 1px var(--accent)' : 'none',
                }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span
                    className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-surface)' : 'var(--bg-subtle)',
                      color: isBalance ? 'var(--success)' : 'var(--accent)',
                    }}
                  >
                    <PaymentMethodIcon id={pm.id} />
                  </span>
                  <div className="min-w-0">
                    <div
                      className="text-xs font-semibold leading-snug break-words"
                      style={{ color: 'var(--ink-primary)' }}
                    >
                      {channelName}
                    </div>
                    {isBalance && (
                      <div
                        className="text-[11px] font-mono-num mt-0.5 font-medium"
                        style={{ color: user ? 'var(--success)' : 'var(--ink-muted)' }}
                      >
                        {user ? formatMoneyFixed(user.balance) : sf.loginToUse}
                      </div>
                    )}
                    {!isBalance && Number(pm.fee_rate_pct || 0) > 0 && (
                      <div className="text-[10.5px] font-mono-num mt-0.5" style={{ color: 'var(--warning)' }}>
                        {fmt(rf.payFeeBadge, { rate: Number(pm.fee_rate_pct) })}
                      </div>
                    )}
                  </div>
                </div>
                <span
                  className="w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors"
                  style={{
                    borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                    backgroundColor: active ? 'var(--accent)' : 'transparent',
                    color: '#FAF9F5',
                  }}
                >
                  {active && <Check className="w-2.5 h-2.5" />}
                </span>
              </button>
            );
          })}
        </div>
        {!!blockedPayments.length && !guestRequiresLogin && (
          <details className="mt-3 text-xs leading-relaxed text-[var(--ink-muted)]">
            <summary className="cursor-pointer">{reasons.options}</summary>
            {blockedPayments.map(({ name, reason }) => (
              <p key={name} className="mt-1">
                {name} · {reasons[reason]}
              </p>
            ))}
          </details>
        )}
      </fieldset>
      {walletOption}

      <div>
        <label htmlFor="order-coupon" className="block text-xs font-semibold mb-1">
          {sf.couponLabel}
        </label>
        <div className="flex gap-2">
          <input
            id="order-coupon"
            type="text"
            value={couponInput}
            disabled={submitting}
            aria-invalid={couponError ? 'true' : undefined}
            aria-describedby={couponError ? 'order-coupon-err' : undefined}
            onChange={(e) => onCouponInputChange(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (couponInput.trim() && !validatingCoupon) {
                  onApplyCoupon();
                }
              }
            }}
            placeholder={sf.couponPlaceholder}
            className="acct-input min-w-0 font-mono-num text-xs flex-1"
          />
          <button
            type="button"
            aria-busy={validatingCoupon}
            disabled={submitting || validatingCoupon || !couponInput.trim()}
            onClick={onApplyCoupon}
            className="px-3.5 py-2 rounded-xl border text-xs font-medium cursor-pointer whitespace-nowrap disabled:opacity-45 inline-flex items-center gap-1"
            style={{
              borderColor: 'var(--accent)',
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            <Tag className="w-3.5 h-3.5" aria-hidden="true" />
            {sf.couponApplyBtn}
          </button>
        </div>
        {couponError && (
          <div
            id="order-coupon-err"
            role="alert"
            className="text-[11px] mt-1 font-medium"
            style={{ color: 'var(--danger)' }}
          >
            {couponError}
          </div>
        )}
        {appliedCoupon && (
          <div role="status" className="text-[11px] mt-1 font-medium" style={{ color: 'var(--success)' }}>
            「{appliedCoupon.name}」 -{formatMoneyFixed(appliedCoupon.discount_amount)}
          </div>
        )}
      </div>

      <div
        data-price-summary
        className="p-3.5 rounded-xl border space-y-2 text-xs [&>div]:gap-3 [&>div>span:first-child]:min-w-0 [&>div>span:first-child]:[overflow-wrap:anywhere] [&>div>span:last-child]:shrink-0"
        style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
      >
        <div className="flex items-center justify-between" style={{ color: 'var(--ink-secondary)' }}>
          <span>
            {sf.subtotalLabel}（{formatMoneyFixed(retailUnitPrice)} × {quantity}）
          </span>
          <span className="font-mono-num">{formatMoneyFixed(retailUnitPrice * quantity)}</span>
        </div>
        {itemSavings > 0 && (
          <div className="flex items-center justify-between" style={{ color: 'var(--success)' }}>
            <span>{agentTier ? `${agentTier.name} · ${sf.discountSavedLabel}` : sf.discountSavedLabel}</span>
            <span className="font-mono-num font-semibold">-{formatMoneyFixed(itemSavings)}</span>
          </div>
        )}
        {selectionCharge > 0 && (
          <div className="flex items-center justify-between text-[var(--ink-secondary)]">
            <span>{sf.selectionCharge}</span>
            <span className="font-mono-num">+{formatMoneyFixed(selectionCharge)}</span>
          </div>
        )}
        {couponOff > 0 && appliedCoupon && (
          <div className="flex items-center justify-between text-[var(--success)]">
            <span>
              {sf.couponDiscount} · {appliedCoupon.code}
            </span>
            <span className="font-mono-num font-semibold">-{formatMoneyFixed(couponOff)}</span>
          </div>
        )}
        {promoUsedPreview > 0 && (
          <div className="flex items-center justify-between" style={{ color: 'var(--success)' }}>
            <span>{sf.promoCreditDeduction}</span>
            <span className="font-mono-num font-semibold">-{formatMoneyFixed(promoUsedPreview)}</span>
          </div>
        )}
        {paymentFeeAmount > 0 && (
          <div className="flex items-center justify-between" style={{ color: 'var(--warning)' }}>
            <span>{fmt(rf.payFeeCheckoutLine, { rate: paymentFeeRatePct })}</span>
            <span className="font-mono-num font-semibold">+{formatMoneyFixed(paymentFeeAmount)}</span>
          </div>
        )}
        <div
          className="pt-1.5 border-t flex items-center justify-between font-semibold"
          style={{ borderColor: 'var(--border-color)', color: 'var(--ink-primary)' }}
        >
          <span>{sf.payableAmountLabel}</span>
          <span className="font-mono-num text-base" style={{ color: 'var(--accent)' }}>
            {formatMoneyFixed(finalPayAmount)}
          </span>
        </div>
        {walletUsed > 0 && (
          <>
            <div className="flex items-center justify-between text-[var(--ink-secondary)]">
              <span>{fundsText[locale][0]}</span>
              <span className="font-mono-num">{formatMoneyFixed(walletUsed)}</span>
            </div>
            <div className="flex items-center justify-between font-medium">
              <span>{fundsText[locale][1]}</span>
              <span className="font-mono-num">{formatMoneyFixed(externalAmount)}</span>
            </div>
          </>
        )}
        {paymentMethod === 'balance' && user && (
          <div
            className="text-[11px] font-mono-num pt-0.5"
            style={{ color: balanceInsufficient ? 'var(--danger)' : 'var(--ink-muted)' }}
          >
            {balanceInsufficient
              ? fmt(sf.balanceShortfall, { diff: formatMoneyFixed(totalAmount - user.balance) })
              : fmt(sf.balanceAfterEst, { remain: formatMoneyFixed(user.balance - totalAmount) })}
          </div>
        )}
      </div>

      {submitError && (
        <div
          role="alert"
          className="p-3 rounded-xl border text-xs font-medium leading-relaxed"
          style={{
            borderColor: 'var(--danger)',
            backgroundColor: 'var(--danger-soft)',
            color: 'var(--danger)',
          }}
        >
          {submitError}
        </div>
      )}

      {activeSpecStock <= 0 ? (
        <Suspense fallback={<div className="h-24 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />}>
          <LazyProductRestockBox
            restockEmail={restockEmail}
            restockDoneMsg={restockDoneMsg}
            restockLoading={restockLoading}
            onRestockEmailChange={onRestockEmailChange}
            onRestockSubscribe={onRestockSubscribe}
          />
        </Suspense>
      ) : guestRequiresLogin ? (
        <div className="space-y-2.5">
          <div
            className="p-3 rounded-xl border text-xs leading-relaxed"
            style={{
              borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border-color))',
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--ink-primary)',
            }}
          >
            {guestLoginReason || sf.guestLoginRequiredNotice}
          </div>
          <button
            type="button"
            onClick={onOpenAuth}
            className="w-full py-3 rounded-xl text-sm font-semibold cursor-pointer inline-flex items-center justify-center gap-2 transition-opacity"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            <LogIn className="w-4 h-4" />
            {sf.guestLoginRequiredBtn}
          </button>
        </div>
      ) : (
        <button
          type="submit"
          data-guest-submit={user ? undefined : ''}
          disabled={
            submitting ||
            blocked ||
            validatingCoupon ||
            balanceInsufficient ||
            !availablePayments.some((method) => method.id === paymentMethod)
          }
          className="w-full py-3 rounded-xl text-sm font-semibold cursor-pointer inline-flex items-center justify-center gap-2 transition-opacity disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
          {balanceInsufficient
            ? sf.insufficientBalanceBtn
            : `${walletUsed > 0 ? fundsText[locale][1] : sf.checkoutBtnPrefix} · ${formatMoneyFixed(externalAmount)}`}
        </button>
      )}
    </>
  );
});

function PaymentMethodIcon({ id }: { id: string }) {
  if (id === 'balance') return <Wallet className="w-3.5 h-3.5" />;
  if (id === 'alipay') return <QrCode className="w-3.5 h-3.5" />;
  if (id.startsWith('usdt_')) return <Coins className="w-3.5 h-3.5" />;
  if (id.startsWith('epay_')) return <Zap className="w-3.5 h-3.5" />;
  return <CreditCard className="w-3.5 h-3.5" />;
}
