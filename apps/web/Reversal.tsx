import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { openConfirm } from './classic/src/components/ConfirmDialog';
import { Notice, type Props, post } from './fields';
import { api, issue, ok } from './shop';

const labels = {
  'zh-CN': [
    '已领取订单例外退款',
    '订单编号（留空查看最近 30 笔）',
    '查询',
    '退款原因',
    '已冲正，请核对退款进度',
    '按原支付构成退回并追回佣金。渠道退款另行核对，已发卡密不会重新入库。',
    '确认退款',
  ],
  'zh-TW': [
    '已領取訂單例外退款',
    '訂單編號（留空查看最近 30 筆）',
    '查詢',
    '退款原因',
    '已沖正，請核對退款進度',
    '依原付款方式退回並追回佣金。通路退款另行核對，已發卡密不會重新入庫。',
    '確認退款',
  ],
  en: [
    'Exceptional refunds for claimed orders',
    'Order ID (blank for last 30)',
    'Search',
    'Reason',
    'Reversed. Check refund progress.',
    'Reverse the sale and commissions. Check each refund method separately. Issued codes stay out of stock.',
    'Confirm refund',
  ],
  ja: [
    '受取後の例外返金',
    '注文 ID（空欄で直近30件）',
    '検索',
    '返金理由',
    '売上取消済み。返金状況をご確認ください。',
    '元の決済内訳に従って売上と報酬を取り消します。返金状況は別途ご確認ください。発行済みコードは在庫に戻りません。',
    '返金を確定',
  ],
  ko: [
    '수령 후 예외 환불',
    '주문 ID (빈칸이면 최근 30건)',
    '검색',
    '환불 사유',
    '매출 취소 완료. 환불 진행 상황을 확인하세요.',
    '원래 결제 수단별로 환불하고 수수료를 회수합니다. 환불 진행 상황을 확인하세요. 발급된 코드는 재입고되지 않습니다.',
    '환불 확인',
  ],
};
const constraints = {
  'zh-CN': ['本人购买的订单应由其他管理员复核。', '请从订单流水进入原订单，按商品明细处理退款。'],
  'zh-TW': ['本人購買的訂單應由其他管理員複核。', '請從訂單記錄開啟原訂單，依商品明細處理退款。'],
  en: [
    'Another administrator must review your purchase.',
    'Use the original order to refund individual items.',
  ],
  ja: [
    'ご自身の注文は別の管理者が確認してください。',
    '注文履歴から元の注文を開き、明細ごとに返金してください。',
  ],
  ko: ['본인의 주문은 다른 관리자가 검토해야 합니다.', '주문 내역의 원래 주문에서 상품별로 환불하세요.'],
};
const renewal = {
  'zh-CN': '请先在订单流水处理以下续费单，再核对原授权。',
  'zh-TW': '請先在訂單記錄處理以下續費單，再核對原授權。',
  en: 'Resolve these renewals in Orders before reversing the original license.',
  ja: '元のライセンスを取り消す前に、注文履歴で以下の更新分を処理してください。',
  ko: '원래 라이선스를 취소하기 전에 주문 내역에서 다음 갱신 건을 처리하세요.',
};
const orders = z.array(
  z.object({
    id: z.uuid(),
    title: z.string(),
    email: z.string(),
    promoCents: z.string().optional(),
    price: z.string().regex(/^\d+$/),
    at: z.string(),
    reason: z.string().nullable(),
    renewals: z.array(z.uuid()),
    blocked: z.enum(['self', 'item', 'reversed', 'renewal']).nullable(),
  })
);
export function Reversal({ t, lang, session }: Props & { lang: string }) {
  const [title, label, search, reason, done, warning, confirm] =
    labels[lang as keyof typeof labels] ?? labels.en;
  const client = useQueryClient();
  const [order, setOrder] = useState('');
  const [self, item] = constraints[lang as keyof typeof constraints] ?? constraints.en;
  const [invalid, setInvalid] = useState('');
  const query = useQuery({
    queryKey: ['reversals', order],
    queryFn: ({ signal }) =>
      api(orders, session, `/finance/reversals${order ? `?id=${encodeURIComponent(order)}` : ''}`, {
        signal,
      }),
  });
  const refund = useMutation({
    mutationFn: (data: { id: string; reason: string }) => api(ok, session, '/finance/reversals', post(data)),
    onSuccess: () => client.invalidateQueries(),
  });
  return (
    <section>
      <h2>{title}</h2>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          const id = String(new FormData(e.currentTarget).get('order')).trim();
          if (id && !z.uuid().safeParse(id).success) {
            setInvalid('order');
            return;
          }
          setInvalid('');
          refund.reset();
          if (order === id) void query.refetch();
          else setOrder(id);
        }}
      >
        <label>
          {label}
          <input
            name="order"
            maxLength={36}
            aria-invalid={invalid === 'order'}
            onChange={() => setInvalid('')}
          />
        </label>
        <button type="submit" disabled={query.isFetching || refund.isPending}>
          {search}
        </button>
      </form>
      {invalid === 'order' && <p role="alert">{t.INVALID}</p>}
      <Notice t={t} result={refund} />
      {query.error ? (
        <p role="alert">{t[issue(query.error)]}</p>
      ) : query.isPending ? (
        <p role="status">{t.busy}</p>
      ) : !query.data.length ? (
        <p>{t.empty}</p>
      ) : (
        query.data.map((row) => (
          <details key={row.id}>
            <summary>
              {row.email} · {row.title} · ¥{formatCny(BigInt(row.price))}{' '}
              {row.promoCents && row.promoCents !== '0' && (
                <>
                  + {t.promo} ¥{formatCny(BigInt(row.promoCents))}
                </>
              )}{' '}
              {row.blocked === 'reversed' ? done : ''}
            </summary>
            <p>
              <code>{row.id}</code> · {new Date(row.at).toLocaleString(lang)}
            </p>
            {row.blocked === 'self' ? (
              <p>{self}</p>
            ) : row.blocked === 'renewal' ? (
              <>
                <p>{renewal[lang as keyof typeof renewal] ?? renewal.en}</p>
                <ul>
                  {row.renewals.map((id) => (
                    <li key={id}>
                      <code>{id}</code>
                    </li>
                  ))}
                </ul>
              </>
            ) : row.blocked === 'item' ? (
              <p>{item}</p>
            ) : row.blocked === 'reversed' ? (
              <p>
                {reason} · {row.reason}
              </p>
            ) : (
              <form
                noValidate
                onSubmit={async (e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const note = String(new FormData(form).get('reason')).trim();
                  if (!note) {
                    setInvalid(row.id);
                    form.querySelector('input')?.focus();
                    return;
                  }
                  setInvalid('');
                  const total = BigInt(row.price) + BigInt(row.promoCents ?? 0);
                  if (
                    (await openConfirm({
                      title: confirm,
                      description: warning,
                      detail: `${row.title} · ¥${formatCny(total)}\n${row.id}\n${note}`,
                      confirmLabel: confirm,
                    })) &&
                    form.isConnected
                  )
                    refund.mutate({ id: row.id, reason: note });
                }}
              >
                <label>
                  {reason}
                  <input
                    name="reason"
                    required
                    maxLength={500}
                    aria-invalid={invalid === row.id}
                    onChange={() => setInvalid('')}
                  />
                </label>
                {invalid === row.id && <p role="alert">{t.INVALID}</p>}
                <button type="submit" disabled={refund.isPending || query.isFetching}>
                  {confirm}
                </button>
              </form>
            )}
          </details>
        ))
      )}
    </section>
  );
}
