import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';
import { RefundQueue } from '../../../../RefundQueue';
import { cancelPayment, checkoutHistory, resumeCheckout } from '../../api/direct-payment';
import { session } from '../../api/orders.api';
import { yuan } from '../../api/platform';
import { openConfirm } from '../../components/ConfirmDialog';
import { dictionary } from '../../components/commerce-copy';
import { words } from '../../components/guest-words';
import { OrderProgress } from '../../components/OrderProgress';
import { useI18n } from '../../i18n';
import { cartText } from '../../i18n/cart';
import { useAccountI18n } from '../../i18n/namespaces/account';
import { useCommonModalsI18n } from '../../i18n/namespaces/common-modals';
import { useDisplayCurrency } from '../../lib/currency';
import type { PaymentIntentInfo } from '../../types';

const Cashier = lazy(() =>
  import('../../components/AsyncCashierModal').then((m) => ({ default: m.AsyncCashierModal }))
);
const labels = {
  'zh-CN': ['商品支付结果', '取消预留', '款项待处理，请勿重复支付', '上一页', '下一页', '已取消'],
  'zh-TW': ['商品付款結果', '取消預留', '款項待處理，請勿重複付款', '上一頁', '下一頁', '已取消'],
  en: [
    'Order payments',
    'Release reservation',
    'Payment under review. Do not pay again.',
    'Previous',
    'Next',
    'Cancelled',
  ],
  ja: [
    '商品のお支払い',
    '予約を解除',
    '入金確認中です。重複して支払わないでください。',
    '前へ',
    '次へ',
    'キャンセル済み',
  ],
  ko: ['상품 결제 결과', '예약 취소', '결제 확인 중입니다. 중복 결제하지 마세요.', '이전', '다음', '취소됨'],
};
export function CheckoutHistory({ refresh }: { refresh: () => void }) {
  const [page, setPage] = useState(0);
  const [confirmed, setConfirmed] = useState<string>();
  const [intent, setIntent] = useState<PaymentIntentInfo | null>(null);
  const { locale } = useI18n();
  const cart = cartText[locale];
  const text = labels[locale],
    m = useCommonModalsI18n(),
    acc = useAccountI18n();
  const { formatMoneyFixed } = useDisplayCurrency();
  const client = useQueryClient();
  const results = useQuery({
    queryKey: ['account', 'checkouts', page],
    queryFn: ({ signal }) => checkoutHistory(session(), page, signal),
    refetchInterval: (q) =>
      !intent && q.state.data?.items.some((item) => item.state === 'pending') ? 15000 : false,
    retry: false,
  });
  const action = useMutation({
    mutationFn: async ({ id, cancel, attempt }: { id: string; cancel: boolean; attempt?: string }) => {
      if (cancel) {
        await cancelPayment(session(), id);
        return null;
      }
      const pending = await resumeCheckout(session(), id, attempt);
      if (!pending) throw new Error('NOT_FOUND');
      return pending.payment_intent;
    },
    onSuccess: setIntent,
    onSettled: (pending) => {
      // 仅打开收银台不改变订单。取消或异常后才查历史，避免旧回包覆盖实付结果。
      if (!pending) void results.refetch();
    },
  });
  const done = (attempt: string) => {
    setConfirmed(attempt);
    setIntent(null);
    refresh();
    void client.invalidateQueries({ queryKey: ['account'] });
  };
  if (!results.error && !page && !results.data?.items.length) return null;
  const unverified = action.isError || results.isError;
  const status = {
    pending: m.cshTitlePending,
    paid: m.cshTitlePaid,
    cancelled: text[5],
    expired: m.cshTitleExpired,
  };
  return (
    <section className="paper-card rounded-2xl p-5 space-y-3 text-xs">
      <h2 className="font-editorial text-lg font-semibold">{text[0]}</h2>
      {(results.error || action.error) && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--bg-subtle)] p-3">
          <p role="alert" className="min-w-0 grow basis-52">
            {cart.retry}
          </p>
          <button
            type="button"
            disabled={results.isFetching || action.isPending}
            className="cursor-pointer rounded-full border px-4 py-2 font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-color)' }}
            onClick={async () => {
              const result = await results.refetch();
              if (result.isSuccess) action.reset();
            }}
          >
            {cart.refresh}
          </button>
        </div>
      )}
      {results.data?.items.map((row) => {
        const group = row.cartHead
          ? `${cart.group} × ${row.groupSize} · ${formatMoneyFixed(yuan(row.groupTotal))}`
          : '';
        const late = row.payments.some((p) => p.state === 'unallocated');
        // 成功回调来自服务端核销。历史列表迟到时，同组每一行都必须停止续付。
        const applied = row.payments.some((p) => p.id === confirmed || p.state === 'applied');
        const pending = row.state === 'pending' && !applied && !late;
        return (
          <article
            key={row.id}
            className="flex flex-wrap gap-2 items-center border-t pt-3"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <div className="grow min-w-0">
              <strong className="break-all">
                {row.title} · {formatMoneyFixed(yuan(row.price))}
              </strong>
              {group && <p>{group}</p>}
              <p className="break-all font-mono-num">{row.orderId ?? row.id}</p>
            </div>
            <span>
              {late
                ? text[2]
                : applied
                  ? status.paid
                  : unverified && pending
                    ? cart.unknown
                    : status[row.state]}
            </span>
            {row.orderId && (
              <a href="/account/orders" className="text-[var(--accent)]">
                {acc.navOrders}
              </a>
            )}
            {row.orderId && <OrderProgress id={row.orderId} state={row.state} />}
            {late && (
              <div className="acct-commerce w-full">
                <RefundQueue
                  t={dictionary[locale]}
                  lang={locale}
                  session={session()}
                  checkout={row.cartHead ?? row.id}
                  showEmpty
                />
              </div>
            )}
            {pending && (
              <>
                {row.payments
                  .filter((p) => p.state === 'pending')
                  .map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="cursor-pointer rounded-xl px-3 py-2 disabled:cursor-not-allowed disabled:opacity-50 text-[var(--accent)]"
                      disabled={action.isPending || unverified}
                      onClick={() => action.mutate({ id: row.id, cancel: false, attempt: p.id })}
                    >
                      {m.cshGoPayBtn}
                      {row.payments.length > 1 &&
                        ` · ${p.provider} ${p.method} · ${formatMoneyFixed(yuan(p.total))}`}
                    </button>
                  ))}
                <button
                  type="button"
                  className="cursor-pointer rounded-xl px-3 py-2 disabled:cursor-not-allowed disabled:opacity-50 border border-[var(--border-color)]"
                  disabled={action.isPending || unverified}
                  onClick={async () => {
                    if (
                      await openConfirm({
                        title: text[1],
                        description: group ? cart.releaseGroup : words[locale].cancelHint,
                        detail: group || row.title,
                        cancelLabel: cart.keep,
                        confirmLabel: text[1],
                      })
                    )
                      action.mutate({ id: row.cartHead ?? row.id, cancel: true });
                  }}
                >
                  {text[1]}
                </button>
              </>
            )}
          </article>
        );
      })}
      <div className="flex gap-3">
        {page > 0 && (
          <button type="button" onClick={() => setPage((n) => n - 1)}>
            {text[3]}
          </button>
        )}
        {results.data?.more && (
          <button type="button" onClick={() => setPage((n) => n + 1)}>
            {text[4]}
          </button>
        )}
      </div>
      {intent && (
        <Suspense fallback={null}>
          <Cashier intent={intent} onClose={() => setIntent(null)} onPaid={() => done(intent.intent_no)} />
        </Suspense>
      )}
    </section>
  );
}
