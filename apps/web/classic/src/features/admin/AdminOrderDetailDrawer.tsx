/**
 * 订单完整详情抽屉弹窗：查看明文卡密、买家自定义表单、买家 IP（一键拉黑）、风控放行与人工发货/掉单补单
 */

import { Ban, CheckCircle2, Loader2, Send, ShieldAlert, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { openConfirm } from '../../components/ConfirmDialog';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import { useCommerceI18n } from '../../i18n/namespaces/commerce';
import { useCommonModalsI18n } from '../../i18n/namespaces/common-modals';
import { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import { useSaasI18n } from '../../i18n/namespaces/saas';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../../lib/uiHelpers';
import {
  useAddIpBlacklistMutation,
  useAdminOrderDetailQuery,
  useApproveRiskOrderMutation,
  useManualConfirmOrderMutation,
} from '../../queries/admin-ops.queries';
import { resolveAdminOrderStatusMeta } from './admin-order-status';

interface AdminOrderDetailDrawerProps {
  orderNo: string | null;
  manualFocus?: boolean;
  onClose: () => void;
  onChanged?: () => Promise<void>;
  showToast: (msg: string) => void;
}

export function AdminOrderDetailDrawer({
  orderNo,
  manualFocus,
  onClose,
  onChanged,
  showToast,
}: AdminOrderDetailDrawerProps) {
  const ac = useAdminCoreI18n(),
    cm = useCommerceI18n(),
    ss = useSaasI18n();
  const rf = useRiskControlI18n();
  const aa = useAdminAgentsI18n();
  const m = useCommonModalsI18n();
  const [manualPayload, setManualPayload] = useState('');
  const [manualNote, setManualNote] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(true);
  const orderScopeSeqRef = useRef(0);
  const busyRef = useRef(false);
  const closingRef = useRef(false);

  const detailQuery = useAdminOrderDetailQuery(orderNo);
  const banIpMutation = useAddIpBlacklistMutation();
  const approveMutation = useApproveRiskOrderMutation();
  const manualConfirmMutation = useManualConfirmOrderMutation();
  const busy = banIpMutation.isPending || approveMutation.isPending || manualConfirmMutation.isPending;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      orderScopeSeqRef.current += 1;
      busyRef.current = false;
      closingRef.current = false;
    };
  }, []);

  const handleClose = useCallback(() => {
    if (busyRef.current || closingRef.current) return;
    closingRef.current = true;
    const closeSeq = ++orderScopeSeqRef.current;
    void closeDialogSmoothly(dialogRef.current)
      .then(() => {
        if (mountedRef.current && orderScopeSeqRef.current === closeSeq) {
          onClose();
        }
      })
      .finally(() => {
        if (orderScopeSeqRef.current === closeSeq) {
          closingRef.current = false;
        }
      });
  }, [onClose]);

  useEffect(() => {
    orderScopeSeqRef.current += 1;
    busyRef.current = false;
    closingRef.current = false;
    if (orderNo !== null) {
      setManualPayload('');
      setManualNote('');
    }
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (orderNo !== null) {
      openDialogModal(dlg);
    } else if (dlg.open) {
      dlg.close?.();
    }
    return attachDialogLightDismissFallback(dlg, onClose, () => !busyRef.current);
  }, [orderNo, onClose]);

  const manualSection = useRef<HTMLDivElement>(null);
  const delivery = manualConfirmMutation.isSuccess ? null : detailQuery.data?.order.manualDelivery;
  useEffect(() => {
    if (manualFocus && delivery) {
      manualSection.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>('textarea,input')?.focus();
    }
  }, [manualFocus, delivery]);
  if (!orderNo) return null;

  const order = detailQuery.data?.order;
  const status = order && resolveAdminOrderStatusMeta(order.status, { ac, cm, ss, rf });
  const intent = detailQuery.data?.payment_intent;
  const invalidCode = /[\r\n\0]/.test(manualPayload.trim());

  const handleBanIp = async (ip: string) => {
    if (busy || busyRef.current) return;
    const reqSeq = orderScopeSeqRef.current;
    busyRef.current = true;
    try {
      await banIpMutation.mutateAsync({ ipPattern: ip, reason: `Order ${orderNo}` });
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      showToast(rf.riskIpAddedToast);
    } catch (err) {
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (orderScopeSeqRef.current === reqSeq) {
        busyRef.current = false;
      }
    }
  };

  const handleApproveRisk = async () => {
    if (busy || busyRef.current) return;
    const reqSeq = orderScopeSeqRef.current;
    busyRef.current = true;
    try {
      const res = await approveMutation.mutateAsync({ orderNo, note: manualNote.trim() });
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      showToast(fmt(rf.ordApproveRiskToast, { status: res.status }));
      await onChanged?.();
    } catch (err) {
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (orderScopeSeqRef.current === reqSeq) {
        busyRef.current = false;
      }
    }
  };

  const handleManualConfirm = async () => {
    if (busy || busyRef.current) return;
    const reqSeq = orderScopeSeqRef.current;
    busyRef.current = true;
    try {
      if (
        !delivery ||
        invalidCode ||
        !(await openConfirm({
          title: rf.ordManualConfirmTitle,
          description: manualPayload.trim() ? rf.ordManualReplace : rf.ordManualOriginal,
          detail: orderNo,
          confirmLabel: rf.ordManualConfirmBtn,
          tone: 'accent',
        }))
      )
        return;
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      await manualConfirmMutation.mutateAsync({
        orderNo,
        manualPayload: delivery === 'card' ? manualPayload.trim() : '',
        note: manualNote.trim(),
      });
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      setManualPayload('');
      setManualNote('');
      // 交付已完成，概览刷新不再阻止关闭或占用焦点。
      busyRef.current = false;
      dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
      showToast(rf.ordManualConfirmToast);
      await onChanged?.();
    } catch (err) {
      if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (orderScopeSeqRef.current === reqSeq) {
        busyRef.current = false;
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: busy ? 'none' : 'any' } as Record<string, string>)}
      aria-labelledby="admin-order-detail-title"
      className="acct-dialog acct-dialog-wide"
    >
      <div className="w-full max-h-[88vh] flex flex-col overflow-hidden text-xs">
        <div
          className="px-4 sm:px-6 py-4 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div>
            <h3 id="admin-order-detail-title" className="font-editorial text-lg font-semibold">
              {rf.ordDetailTitle}
            </h3>
            <div className="font-mono-num text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {orderNo}
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleClose}
            aria-label={m.closeBtnAria}
            className="p-3 -mr-2 rounded-lg cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--ink-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
          {detailQuery.isError ? (
            <div role="alert" className="grid justify-items-start gap-3">
              <span>{rf.ordFailed}</span>
              <button type="button" className="acct-btn-secondary" onClick={() => void detailQuery.refetch()}>
                {rf.ordRetry}
              </button>
            </div>
          ) : detailQuery.isLoading || !order ? (
            <div className="py-12 flex justify-center">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
          ) : (
            <>
              {order.risk_note && (
                <div
                  className="p-3.5 rounded-xl border flex items-start gap-2"
                  style={{
                    borderColor: 'var(--danger)',
                    backgroundColor: 'var(--danger-soft)',
                    color: 'var(--danger)',
                  }}
                >
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">{rf.ordDetailRiskReason}</div>
                    <div className="mt-0.5">{order.risk_note}</div>
                  </div>
                </div>
              )}

              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4 rounded-xl border"
                style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div>
                  <span style={{ color: 'var(--ink-muted)' }}>{ac.ordColProd} · </span>
                  <strong>
                    {order.product_title} {order.spec_name} × {order.quantity}
                  </strong>
                </div>
                <div className="font-mono-num">
                  <span style={{ color: 'var(--ink-muted)' }}>{rf.ordAmount} · </span>
                  <strong>¥{Number(order.total_amount).toFixed(2)}</strong>
                  {order.payment_fee_amount > 0 && (
                    <span className="ml-1.5" style={{ color: 'var(--warning)' }}>
                      (+{rf.ordDetailPayFee} ¥{order.payment_fee_amount.toFixed(2)})
                    </span>
                  )}
                  <span
                    className="ml-2 px-2 py-0.5 rounded-full"
                    style={{ backgroundColor: status?.bg, color: status?.color }}
                  >
                    {status?.label}
                  </span>
                </div>
                <div className="font-mono-num">
                  <span style={{ color: 'var(--ink-muted)' }}>{ac.ordColEmail} · </span>
                  {order.contact_email}
                </div>
                {order.buyer_ip && (
                  <div className="flex items-center gap-2 font-mono-num">
                    <span style={{ color: 'var(--ink-muted)' }}>{rf.ordDetailBuyerIp}: </span>
                    <span>{order.buyer_ip || '-'}</span>
                    {order.buyer_ip && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleBanIp(order.buyer_ip)}
                        className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-lg border cursor-pointer"
                        style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                      >
                        <Ban className="w-3 h-3" />
                        {rf.ordDetailBanIpBtn}
                      </button>
                    )}
                  </div>
                )}
                {intent && (
                  <div
                    className="sm:col-span-2 font-mono-num text-[11px]"
                    style={{ color: 'var(--ink-muted)' }}
                  >
                    Intent: {intent.intent_no} ({intent.provider} · {intent.pay_amount} {intent.currency} ·{' '}
                    {intent.status}) {intent.provider_trade_no ? `· Trade: ${intent.provider_trade_no}` : ''}
                  </div>
                )}
              </div>

              {Object.keys(order.custom_inputs || {}).length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-semibold">{rf.ordDetailCustomInputs}</div>
                  <div
                    className="p-3 rounded-xl border font-mono-num space-y-1"
                    style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
                  >
                    {Object.entries(order.custom_inputs).map(([k, v]) => (
                      <div key={k}>
                        <span style={{ color: 'var(--ink-muted)' }}>{k}: </span>
                        <span>{v}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {order.delivered_payload && (
                <div className="space-y-1.5">
                  <div className="font-semibold">{rf.ordDetailDeliveredCards}</div>
                  <pre
                    className="p-3 rounded-xl border font-mono-num text-[11.5px] whitespace-pre-wrap break-all max-h-48 overflow-y-auto"
                    style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
                  >
                    {order.delivered_payload}
                  </pre>
                </div>
              )}

              {order.status === 'risk_review' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleApproveRisk()}
                  className="w-full py-2.5 rounded-xl font-semibold cursor-pointer inline-flex items-center justify-center gap-1.5"
                  style={{ backgroundColor: 'var(--success)', color: '#FAF9F5' }}
                >
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                  {rf.ordApproveRiskBtn}
                </button>
              )}

              {delivery && (
                <div
                  ref={manualSection}
                  data-delivery-panel
                  className="p-4 rounded-xl border space-y-2.5"
                  style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-canvas)' }}
                >
                  <div className="font-semibold">{rf.ordManualConfirmTitle}</div>
                  <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    {delivery === 'card' ? rf.ordManualConfirmHint : rf.ordManualOriginal}
                  </p>
                  {delivery === 'card' && (
                    <textarea
                      maxLength={2048}
                      readOnly={busy}
                      aria-invalid={invalidCode}
                      spellCheck={false}
                      autoComplete="off"
                      aria-label={rf.ordManualPayloadPlaceholder}
                      rows={3}
                      value={manualPayload}
                      onChange={(e) => setManualPayload(e.target.value)}
                      placeholder={rf.ordManualPayloadPlaceholder}
                      className="acct-input font-mono-num text-xs"
                    />
                  )}
                  {invalidCode && (
                    <p role="alert" className="text-xs text-[var(--danger)]">
                      {rf.ordManualSingle}
                    </p>
                  )}
                  <input
                    maxLength={500}
                    readOnly={busy}
                    aria-label={rf.ordManualNotePlaceholder}
                    type="text"
                    value={manualNote}
                    onChange={(e) => setManualNote(e.target.value)}
                    placeholder={rf.ordManualNotePlaceholder}
                    className="acct-input text-xs"
                  />
                  <button
                    type="button"
                    disabled={busy || invalidCode}
                    data-confirm-delivery
                    onClick={() => void handleManualConfirm()}
                    className="acct-btn-primary min-h-10"
                  >
                    {busy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    {rf.ordManualConfirmBtn}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
