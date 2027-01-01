import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { externalProviders } from '../../packages/contracts/payment-policy';
import { formatCny } from '../../packages/money';
import { openConfirm } from './classic/src/components/ConfirmDialog';
import { Notice, type Props, post } from './fields';
import { type RefundSale, refundProgress } from './refund-progress';
import { api, issue } from './shop';

const labels = {
  'zh-CN': {
    category: '问题类型',
    missing: '未收到',
    invalid: '无法使用',
    description: '描述不符',
    exchange: '申请换货',
    refund: '申请退款',
    other: '其他',
    full: '整单退款',
    cents: '独立补偿（分）',
    grant: '发放钱包补偿',
    title: '退款进度',
    settled: '已退回',
    outstanding: '待退回',
    promo: '消费金',
    channel: '原渠道已退',
    waiting: '待审核',
    processing: '原路处理中',
    returned: '已原路退回',
    failed: '原路退回失败，请联系商家核对',
    wallet: '已退钱包',
    accept: '同意改退钱包，放弃原路退款',
    approve: '批准原路退款',
    retryOriginal: '已核实上次失败，重新申请原退',
    walletQuestion: '改退店铺钱包？',
    walletConsent: '确认后，这笔款项将退到本店钱包，原支付渠道不再退款。',
    walletAction: '同意改退钱包',
    channelAction: '提交原退',
    queued: '已冻结，等待发送',
    confirm: '确认执行此操作？',
    late: '迟到或重复付款',
  },
  'zh-TW': {
    category: '問題類型',
    missing: '未收到',
    invalid: '無法使用',
    description: '描述不符',
    exchange: '申請換貨',
    refund: '申請退款',
    other: '其他',
    full: '整筆退款',
    cents: '獨立補償（分）',
    grant: '發放錢包補償',
    title: '退款進度',
    settled: '已退回',
    outstanding: '待退回',
    promo: '消費金',
    channel: '原管道已退',
    waiting: '待審核',
    processing: '原路處理中',
    returned: '已原路退回',
    failed: '原路退回失敗，請聯絡商家確認',
    wallet: '已退錢包',
    accept: '同意改退錢包，放棄原路退款',
    approve: '批准原路退款',
    retryOriginal: '已確認上次失敗，重新申請原路退款',
    walletQuestion: '改退店鋪錢包？',
    walletConsent: '確認後，款項會退至本店錢包，原付款管道將不再退款。',
    walletAction: '同意改退錢包',
    channelAction: '提交原路退款',
    queued: '已凍結，等待傳送',
    confirm: '確認執行此操作？',
    late: '延遲或重複付款',
  },
  en: {
    category: 'Issue',
    missing: 'Missing delivery',
    invalid: 'Not working',
    description: 'Not as described',
    exchange: 'Exchange',
    refund: 'Refund',
    other: 'Other',
    full: 'Refund order',
    cents: 'Separate compensation (CNY cents)',
    grant: 'Credit wallet',
    title: 'Refund progress',
    settled: 'Refunded',
    outstanding: 'Outstanding',
    promo: 'Store credit',
    channel: 'Returned by provider',
    waiting: 'Awaiting review',
    processing: 'Returning to original method',
    returned: 'Returned to original method',
    failed: 'Refund failed. Contact the shop.',
    wallet: 'Returned to wallet',
    accept: 'Accept wallet instead and waive original refund',
    approve: 'Approve original refund',
    retryOriginal: 'Confirm previous failure and retry original refund',
    walletQuestion: 'Refund to this store’s wallet?',
    walletConsent:
      'The refund will go to this store’s wallet. You will no longer receive it through the original payment method.',
    walletAction: 'Accept wallet refund',
    channelAction: 'Submit refund',
    queued: 'Reserved, awaiting submission',
    confirm: 'Confirm this action?',
    late: 'Late or duplicate payment',
  },
  ja: {
    category: '種類',
    missing: '未着',
    invalid: '利用不可',
    description: '説明と異なる',
    exchange: '交換',
    refund: '返金',
    other: 'その他',
    full: '全額返金',
    cents: '別途補償（分）',
    grant: '残高に補償',
    title: '返金状況',
    settled: '返金済み',
    outstanding: '未返金',
    promo: 'ストアクレジット',
    channel: '決済元に返金済み',
    waiting: '審査待ち',
    processing: '元の決済方法へ返金中',
    returned: '元の決済方法へ返金済み',
    failed: '返金失敗。店舗にお問い合わせください',
    wallet: '残高に返金済み',
    accept: '元の決済方法への返金を放棄し残高で受け取る',
    approve: '元の決済方法への返金を承認',
    retryOriginal: '前回の失敗を確認して元の決済方法へ再申請',
    walletQuestion: '店舗の残高に返金しますか？',
    walletConsent: '同意すると、この店舗の残高に返金されます。元のお支払い方法には返金されません。',
    walletAction: '残高への返金に同意',
    channelAction: '返金を申請',
    queued: '確保済み、送信待ち',
    confirm: '実行しますか？',
    late: '遅延・重複決済',
  },
  ko: {
    category: '유형',
    missing: '미수령',
    invalid: '사용 불가',
    description: '설명 불일치',
    exchange: '교환',
    refund: '환불',
    other: '기타',
    full: '전액 환불',
    cents: '별도 보상(펀)',
    grant: '지갑 보상',
    title: '환불 진행',
    settled: '환불 완료',
    outstanding: '미환불',
    promo: '스토어 크레딧',
    channel: '원 결제 수단 환불 완료',
    waiting: '검토 대기',
    processing: '원 결제 수단 처리 중',
    returned: '원 결제 수단 환불 완료',
    failed: '환불 실패. 판매자에게 문의하세요',
    wallet: '지갑 환불 완료',
    accept: '원 결제 환불 포기 및 지갑 환불 동의',
    approve: '원 결제 환불 승인',
    retryOriginal: '이전 실패 확인 후 원 결제 환불 재신청',
    walletQuestion: '매장 지갑으로 환불할까요?',
    walletConsent: '동의하면 이 매장 지갑으로 입금되며 원래 결제 수단으로 환불되지 않습니다.',
    walletAction: '지갑 환불에 동의',
    channelAction: '환불 요청',
    queued: '금액 보류 중, 전송 대기',
    confirm: '진행할까요?',
    late: '지연 또는 중복 결제',
  },
};
export function service(lang: string) {
  return labels[lang as keyof typeof labels] ?? labels.en;
}
const refunds = z.array(
  z.object({
    payment: z.uuid(),
    receipt: z.uuid(),
    attempt: z.uuid().nullable(),
    sentAt: z.string().nullable(),
    provider: z.enum(externalProviders),
    cents: z.string(),
    created: z.string(),
    resolvedAt: z.string().nullish(),
    own: z.boolean(),
    title: z.string(),
    orderId: z.uuid().nullable(),
    status: z.enum(['waiting', 'processing', 'returned', 'failed', 'wallet']),
  })
);
export function RefundQueue({
  session,
  t,
  lang,
  checkout,
  showEmpty,
  readOnly,
  sale,
  help,
}: Props & {
  lang: string;
  checkout?: string;
  showEmpty?: boolean;
  readOnly?: boolean;
  sale?: RefundSale;
  help?: { hint: string; label: string; open: () => void };
}) {
  const w = service(lang);
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['refunds', checkout],
    gcTime: 0,
    queryFn: ({ signal }) =>
      api(refunds, session, checkout ? `/refunds?checkout=${checkout}` : '/refunds', { signal }),
    refetchInterval: (q) =>
      q.state.data?.some((r) => r.status === 'processing' || r.status === 'waiting')
        ? q.state.dataUpdateCount < 4
          ? 2500
          : 15000
        : false,
  });
  const action = useMutation({
    meta: { affectsSale: true },
    mutationFn: async (r: z.infer<typeof refunds>[number]) => {
      const ok = z.object({ ok: z.literal(true) });
      if (r.own) return api(ok, session, `/refunds/${r.payment}/wallet`, post({}));
      const retryOf = r.status === 'failed' ? r.attempt : undefined;
      if (r.provider === 'usdt') return api(ok, session, '/usdt/refund', post({ id: r.receipt, retryOf }));
      return api(
        z.object({ state: z.string() }),
        session,
        `/returns/${r.receipt}/start?provider=${r.provider}`,
        post({ reason: `收银台退款 ${r.payment}`, retryOf })
      );
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ['refunds'] });
      await client.invalidateQueries({ queryKey: ['store'] });
    },
  });
  if (list.error)
    return (
      <p role="alert">
        {t[issue(list.error)]}
        <button type="button" onClick={() => list.refetch()}>
          {t.retry}
        </button>
      </p>
    );
  if (!list.data?.length) return showEmpty ? <p role="status">{list.isPending ? t.busy : t.empty}</p> : null;
  const totals = refundProgress(sale, list.data);
  return (
    <section>
      <h3>{w.title}</h3>
      {totals && (
        <div role="status" className="space-y-1 break-words text-sm">
          <b>
            {w.settled} ¥{formatCny(totals.settled)} · {w.outstanding} ¥{formatCny(totals.outstanding)}
          </b>
          {totals.wallet > 0n && (
            <p>
              {w.wallet} · ¥{formatCny(totals.wallet)}
            </p>
          )}
          {totals.promo > 0n && (
            <p>
              {w.promo} · {w.settled} ¥{formatCny(totals.promo)}
            </p>
          )}
          {totals.channel > 0n && (
            <p>
              {w.channel} · ¥{formatCny(totals.channel)}
            </p>
          )}
        </div>
      )}
      {help && list.data.some((row) => row.status === 'failed') && (
        <div role="alert">
          <p>{help.hint}</p>
          <button type="button" onClick={help.open}>
            {help.label}
          </button>
        </div>
      )}
      <button type="button" disabled={list.isFetching} onClick={() => void list.refetch()}>
        {t.refresh}
      </button>
      {list.data.map((r) => {
        const label = r.own ? w.accept : r.status === 'failed' ? w.retryOriginal : w.approve;
        const provider = { stripe: 'Stripe', alipay: 'Alipay', epay: 'Epay', usdt: 'USDT' }[r.provider];
        const value = `${provider} · ¥${formatCny(BigInt(r.cents))}`;
        return (
          <article key={r.payment}>
            <b aria-live="polite">
              {r.title} · {value} · {r.status === 'processing' && !r.sentAt ? w.queued : w[r.status]}
            </b>
            <p>
              {r.orderId ?? w.late} · {new Date(r.created).toLocaleString(lang)}
              {r.resolvedAt && <> → {new Date(r.resolvedAt).toLocaleString(lang)}</>}
            </p>
            <small className="block break-all">{r.receipt}</small>
            {!readOnly && (r.status === 'waiting' || (r.status === 'failed' && r.attempt)) && (
              <button
                type="button"
                disabled={action.isPending}
                onClick={async () => {
                  const approved = await openConfirm({
                    title: r.own ? w.walletQuestion : label,
                    description: r.own ? w.walletConsent : w.confirm,
                    detail: `${r.title}\n${value}\n${r.orderId ?? r.receipt}`,
                    confirmLabel: r.own ? w.walletAction : w.channelAction,
                    tone: 'danger',
                  });
                  if (approved) action.mutate(r);
                }}
              >
                {label}
              </button>
            )}
            {action.variables?.payment === r.payment && <Notice t={t} result={action} />}
          </article>
        );
      })}
    </section>
  );
}
