import type {
  adminManualConfirmOrderSchema,
  adminOrdersSearchQuerySchema,
} from '@shared/contracts/risk.contract';
import type { z } from 'zod';

type AdminOrderSearchQuery = z.infer<typeof adminOrdersSearchQuerySchema>;
type AdminManualConfirmOrderInput = z.infer<typeof adminManualConfirmOrderSchema>;

import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import { canBuyAtAgentPrice } from '@shared/domain/pricing';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import { type AuditActorContext, recordAdminAudit } from '../../infra/audit';
import { readDeliveryPayload, sealDeliveryPayload } from '../../infra/credential-storage';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { dispatchOrderDeliveryEmail } from '../../infra/mail';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { readWalletEvent, walletEventKey } from '../account/wallet-event.repo';
import { getAgentLineageNode, settleOrderProfitDispatch } from '../agent/settlement.service';
import {
  checkOrderAvailabilityWithBundle,
  executeBundleFulfillment,
  fulfillSelectedCardAtomically,
} from '../commerce/commerce-checkout.helper';
import { executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderRiskFlashSaleKey,
  claimImmediateOrderFlashSaleRepo,
  rollbackImmediateOrderFlashSaleRepo,
} from '../orders/orders.balance-recovery.repo';
import { findActiveAgentByUserIdForOrder } from '../orders/orders.repo';
import { findOrderByNo, findProductById, resolveSiteBrandName } from '../payment/payment.order.repo';
import { refundDirectCollectFloorAtomicRepo } from '../payment/payment-posting.repo';
import {
  deductAgentDirectCollectFloorAtomic,
  settleDirectCollectUpstreamProfits,
} from '../payment/tenant-payment.service';
import {
  clearRefundedDirectCollectFloorEventsRepo,
  completeAdminOrderFulfillRepo,
  findPaymentIntentByNoRepo,
  lockOrderForAdminFulfillCasRepo,
  restoreOrderStatusRepo,
  searchAdminOrdersRepo,
} from './admin.orders-cards.repo';

/** 总控订单高级检索（支持单号/邮箱/买家 IP 搜索，以及状态、支付方式筛选与分页） */
export async function searchAdminOrders(env: Env, query: AdminOrderSearchQuery) {
  const { total, rows } = await searchAdminOrdersRepo(createDb(env.DB), query);

  return {
    total,
    page: query.page,
    page_size: query.page_size,
    items: rows.map((o) => ({
      id: o.id,
      order_no: o.orderNo,
      public_order_no: o.publicOrderNo,
      product_id: o.productId,
      product_title: o.productTitle,
      spec_id: o.specId,
      spec_name: o.specName,
      quantity: o.quantity,
      unit_price: o.unitPrice,
      total_amount: o.totalAmount,
      payment_fee_amount: Number(o.paymentFeeAmount || 0),
      discount_amount: o.discountAmount,
      promo_used_amount: o.promoUsedAmount,
      commission_amount: o.commissionAmount,
      contact_email: o.contactEmail,
      buyer_ip: o.buyerIp || '',
      payment_method: o.paymentMethod,
      channel: o.channel,
      status: o.status,
      risk_flag: o.riskFlag || '',
      risk_note: o.riskNote || '',
      fulfillment_source: o.fulfillmentSource,
      upstream_error: o.upstreamError,
      agent_id: o.agentId,
      tenant_slug: o.tenantSlug,
      created_at: o.createdAt,
    })),
  };
}

/** 总控订单完整详情（含解密已发卡密、买家自定义表单、买家 IP、风控原因与支付流水） */
export async function getAdminOrderDetail(env: Env, orderNo: string) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order) throw Errors.notFound('订单不存在');
  const [deliveredPlain, intent] = await Promise.all([
    order.deliveredPayload
      ? readDeliveryPayload(env, order.orderNo, order.deliveredPayload)
      : Promise.resolve(''),
    order.paymentIntentNo ? findPaymentIntentByNoRepo(db, order.paymentIntentNo) : Promise.resolve(null),
  ]);

  return {
    order: {
      id: order.id,
      order_no: order.orderNo,
      public_order_no: order.publicOrderNo,
      user_id: order.userId,
      agent_id: order.agentId,
      tenant_slug: order.tenantSlug,
      product_id: order.productId,
      product_owner_agent_id: order.productOwnerAgentId,
      product_title: order.productTitle,
      spec_id: order.specId,
      spec_name: order.specName,
      quantity: order.quantity,
      unit_price: order.unitPrice,
      total_amount: order.totalAmount,
      payment_fee_amount: Number(order.paymentFeeAmount || 0),
      discount_amount: order.discountAmount,
      coupon_code: order.couponCode,
      coupon_discount: order.couponDiscount,
      promo_used_amount: order.promoUsedAmount,
      commission_amount: order.commissionAmount,
      contact_email: order.contactEmail,
      buyer_ip: order.buyerIp || '',
      payment_method: order.paymentMethod,
      settlement_mode: order.settlementMode,
      channel: order.channel,
      status: order.status,
      risk_flag: order.riskFlag || '',
      risk_note: order.riskNote || '',
      fulfillment_source: order.fulfillmentSource,
      upstream_order_no: order.upstreamOrderNo,
      upstream_cost_total: order.upstreamCostTotal,
      upstream_status: order.upstreamStatus,
      upstream_error: order.upstreamError,
      custom_inputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
      delivered_payload: deliveredPlain,
      warranty_type: order.warrantyType,
      warranty_days: order.warrantyDays,
      warranty_summary: order.warrantySummary,
      created_at: order.createdAt,
    },
    payment_intent: intent
      ? {
          intent_no: intent.intentNo,
          provider: intent.provider,
          currency: intent.currency,
          amount_cny: intent.amountCny,
          pay_amount: intent.payAmount,
          status: intent.status,
          fulfill_status: intent.fulfillStatus,
          provider_trade_no: intent.providerTradeNo,
          paid_at: intent.paidAt,
          created_at: intent.createdAt,
        }
      : null,
  };
}

/** 内部通用：将待发/待审/掉单推进为自动发卡或人工发货交付，并结清代理分润与发卡邮件 */
async function executeAdminOrderFulfill(
  env: Env,
  actor: AuditActorContext,
  orderNo: string,
  originUrl: string,
  options: {
    allowedStatuses: string[];
    manualPayload?: string;
    note?: string;
    actionName: string;
  }
) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order) throw Errors.notFound('订单不存在');
  if (!options.allowedStatuses.includes(order.status)) {
    throw Errors.conflict(`订单当前状态为 ${order.status}，不支持该操作`);
  }

  const product = await findProductById(db, order.productId);
  const qty = Math.max(1, Number(order.quantity || 1));
  const manualText = (options.manualPayload || '').trim();

  // CAS 锁单至 processing 防止多管理员并发重复放行/补发，异常路径必须恢复原状态防止僵死
  const locked = await lockOrderForAdminFulfillCasRepo(db, order.orderNo, options.allowedStatuses);
  if (!locked) throw Errors.conflict('订单状态已被其他操作并发变更，请刷新后重试');

  let finalStatus = 'delivered';
  let deliveredPlain = manualText;
  let fulfillmentSource: 'local' | 'upstream' = 'local';
  let upstreamSourceId: number | null = null;
  let upstreamOrderNo = '';
  let upstreamCostTotal = 0;
  let upstreamStatus = 'none';
  let upstreamError = '';
  let completedWritten = false;
  let flashClaimedHere = false;
  let floorDeductedHere = false;
  let floorSellerUserId = 0;
  let floorAmount = 0;

  try {
    // 1. 读取支付单快照（含主站单价、秒杀标记、预选卡密、强制上游标记与 B2B 批采代理 ID）
    const intent = order.paymentIntentNo ? await findPaymentIntentByNoRepo(db, order.paymentIntentNo) : null;
    const intentPayload = safeJsonParse<{
      buyer_wholesale_agent_id?: number;
      fulfill_flash_sale_claimed?: number;
      fulfillment?: {
        specId?: string;
        stockMode?: string;
        deliveryType?: string;
        upstreamOnly?: boolean;
        mainUnitPrice?: number;
        isFlashSale?: boolean;
        groupBuyMode?: 'start' | 'join';
        groupBuyCode?: string;
        selectedCardId?: number;
      };
    }>(intent?.payloadJson || '{}', {});
    const fulfillmentSnap = intentPayload.fulfillment;

    // 2. 预解析商品规格、组合套餐与主站基准单价
    const specs = safeJsonParse<ProductSpec[]>(product?.specsJson || '[]', []);
    const spec = specs.find((s) => s.id === (order.specId || 'default')) ??
      specs[0] ?? {
        id: order.specId || 'default',
        name: order.specName || '标准版',
        price: Number(product?.basePrice ?? order.unitPrice),
      };
    const bundleItems = normalizeBundleItems(product?.bundleItemsJson);
    const resolvedMainUnitPrice =
      typeof fulfillmentSnap?.mainUnitPrice === 'number' && fulfillmentSnap.mainUnitPrice > 0
        ? fulfillmentSnap.mainUnitPrice
        : (spec?.price ?? order.unitPrice);
    const baseMainTotal = roundCurrency(resolvedMainUnitPrice * qty);
    const effectiveProductOwner = Number(order.productOwnerAgentId || product?.ownerAgentId || 0);
    const sellingAgentId = order.agentId ? Number(order.agentId) : 0;

    // 3. 自动履约模式先预检库存（此时尚未占秒杀与扣底价，无货时直接快速失败）
    let availability: Awaited<ReturnType<typeof checkOrderAvailabilityWithBundle>> | null = null;
    if (!manualText) {
      if (!product) {
        throw Errors.notFound('商品已被删除，无法自动扣库发卡，请改填自定义发货凭证');
      }
      availability = await checkOrderAvailabilityWithBundle(env, db, {
        product,
        selectedSpec: spec,
        specsCount: specs.length,
        qty,
        bundleItems,
      });
      if (!availability.available || (fulfillmentSnap?.upstreamOnly && !availability.hasHealthyUpstream)) {
        throw Errors.conflict(availability.errorMessage || '当前库存不足，请先补货或填写人工发货内容');
      }
      if (fulfillmentSnap?.upstreamOnly) {
        availability.forceUpstreamOnly = true;
      }
    }

    // 4. 秒杀名额原子占位（幂等防重：风控拦截在秒杀占位之前，放行时需补扣额度）
    // 唯一权威判定来源：异步单 paymentIntent 快照标记，或即时风控单进入 risk_review 时原子落盘的持久化标记
    const hasRiskFlashSaleMarker =
      !intent && !order.groupBuySessionId && order.status === 'risk_review'
        ? Boolean(await readWalletEvent(db, balanceOrderRiskFlashSaleKey(order.orderNo)))
        : false;
    const isFlashSaleOrder = fulfillmentSnap?.isFlashSale === true || hasRiskFlashSaleMarker;

    if (
      product &&
      isFlashSaleOrder &&
      ['risk_review', 'pending_payment', 'expired'].includes(order.status) &&
      !intentPayload.fulfill_flash_sale_claimed
    ) {
      const existingFlashEvent = await readWalletEvent(db, balanceOrderFlashSaleKey(order.orderNo));
      if (!existingFlashEvent) {
        const claimedFlash = await claimImmediateOrderFlashSaleRepo(db, order.orderNo, {
          productId: product.id,
          quantity: qty,
        });
        if (!claimedFlash) {
          throw Errors.conflict('限时秒杀名额已抢空，无法放行');
        }
        flashClaimedHere = true;
      }
    }

    // 5. 分站直收平台代销商品：放行前原子扣取站长拿货底价（支持已退底价订单清理旧事件对后重扣）
    if (
      order.settlementMode === 'tenant_direct_collect' &&
      effectiveProductOwner === 0 &&
      sellingAgentId > 0
    ) {
      const debitKey = walletEventKey('direct-collect-floor', order.orderNo);
      const refundKey = walletEventKey('direct-collect-floor-refund', order.orderNo);
      const [existingDebit, existingRefund] = await Promise.all([
        readWalletEvent(db, debitKey),
        readWalletEvent(db, refundKey),
      ]);
      if (existingDebit && !existingRefund) {
        floorAmount = roundCurrency(Number(existingDebit.amount || 0));
        const sellerNode = await getAgentLineageNode(env, sellingAgentId);
        floorSellerUserId = sellerNode?.user_id ?? 0;
      } else {
        if (existingDebit && existingRefund) {
          // 上次放行因并发缺货等异常已原子退还底价，需在 processing 锁内清除已借已还旧事件对后再重扣
          await clearRefundedDirectCollectFloorEventsRepo(db, order.orderNo);
        }
        const funding = await deductAgentDirectCollectFloorAtomic(env, db, {
          orderNo: order.orderNo,
          sellingAgentId,
          baseMainTotal,
          totalAmount: order.totalAmount,
        });
        if (!funding.funded) {
          throw Errors.insufficientBalance(
            `分站站长平台余额不足以支付拿货底价 ¥${funding.floorAmount.toFixed(2)}，无法放行`
          );
        }
        floorDeductedHere = funding.floorAmount > 0;
        floorSellerUserId = funding.sellerUserId;
        floorAmount = funding.floorAmount;
      }
    }

    // 6. 执行自动发卡 / 选卡 / 组合套餐履约
    if (!manualText && product && availability) {
      const selectedCardId = fulfillmentSnap?.selectedCardId;
      const fulfill = selectedCardId
        ? await fulfillSelectedCardAtomically(env, db, {
            orderNo: order.orderNo,
            productId: product.id,
            productOwnerAgentId: product.ownerAgentId,
            specId: spec.id,
            selectedCardId,
          })
        : bundleItems.length > 0
          ? await executeBundleFulfillment(env, db, {
              orderNo: order.orderNo,
              productId: product.id,
              bundleItems,
              qty,
            })
          : await executeUnifiedFulfillment(env, {
              orderNo: order.orderNo,
              channel: 'web',
              paymentMethod: order.paymentMethod || 'manual',
              productId: product.id,
              productOwnerAgentId: product.ownerAgentId,
              productTitle: order.productTitle,
              spec,
              specsCount: specs.length,
              quantity: qty,
              stockMode: product.stockMode || 'cards',
              deliveryType: 'auto',
              contactEmail: order.contactEmail,
              totalAmount: order.totalAmount,
              originUrl,
              customInputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
              availability,
            });
      if (!fulfill.ok) {
        throw Errors.conflict(fulfill.conflictError || '自动出卡失败');
      }
      finalStatus = fulfill.orderStatus;
      deliveredPlain = fulfill.deliveredLines.join('\n');
      fulfillmentSource = fulfill.fulfillmentSource;
      upstreamSourceId = fulfill.upstreamSourceId;
      upstreamOrderNo = fulfill.upstreamOrderNo;
      upstreamCostTotal = fulfill.upstreamCostTotal;
      upstreamStatus = fulfill.upstreamStatus;
      upstreamError = fulfill.upstreamError;
    }

    // 7. 结算代理供应链分润（直收按 b2b_api 派发上级极差；非直收按零售或代理批采分润）
    let commissionAmount = Number(order.commissionAmount || 0);
    if (commissionAmount === 0 && (finalStatus === 'delivered' || finalStatus === 'paid')) {
      if (order.settlementMode === 'tenant_direct_collect') {
        if (effectiveProductOwner === 0 && sellingAgentId > 0 && floorAmount > 0) {
          commissionAmount = await settleDirectCollectUpstreamProfits(env, {
            orderNo: order.orderNo,
            sellingAgentId,
            baseMainTotal,
            floorAmount,
            unitMainPrice: resolvedMainUnitPrice,
            quantity: qty,
          });
        }
      } else {
        let buyerWholesaleAgentId = Number(intentPayload.buyer_wholesale_agent_id || 0);
        if (
          buyerWholesaleAgentId === 0 &&
          !order.groupBuySessionId &&
          effectiveProductOwner === 0 &&
          order.userId
        ) {
          const buyerAgent = await findActiveAgentByUserIdForOrder(db, order.userId);
          if (buyerAgent && canBuyAtAgentPrice(sellingAgentId || null, buyerAgent)) {
            buyerWholesaleAgentId = buyerAgent.id;
          }
        }
        commissionAmount = await settleOrderProfitDispatch({
          env,
          orderNo: order.orderNo,
          productOwnerAgentId: effectiveProductOwner,
          buyerWholesaleAgentId,
          sellingAgentId,
          baseMainTotal,
          totalAmount: order.totalAmount,
          unitMainPrice: resolvedMainUnitPrice,
          quantity: qty,
        });
      }
    }

    const sealed = await sealDeliveryPayload(env, order.orderNo, deliveredPlain);
    await completeAdminOrderFulfillRepo(db, order.orderNo, {
      status: finalStatus,
      deliveredPayload: sealed,
      ...(finalStatus === 'delivered' ? { deliveredAt: order.deliveredAt || new Date().toISOString() } : {}),
      commissionAmount,
      fulfillmentSource,
      upstreamSourceId,
      upstreamOrderNo,
      upstreamCostTotal,
      upstreamStatus,
      upstreamError,
      riskNote: options.note
        ? `${order.riskNote ? `${order.riskNote} | ` : ''}[审核处理] ${options.note}`
        : order.riskNote,
    });
    completedWritten = true;
  } catch (err) {
    if (!completedWritten) {
      // 必须先于 restoreOrderStatusRepo 在 processing 态内原子退还本轮扣取的直收底价与秒杀名额
      if (floorDeductedHere && floorSellerUserId > 0) {
        await refundDirectCollectFloorAtomicRepo(db, {
          orderNo: order.orderNo,
          sellingUserId: floorSellerUserId,
        }).catch(() => undefined);
      }
      if (flashClaimedHere && product) {
        await rollbackImmediateOrderFlashSaleRepo(db, order.orderNo, product.id).catch(() => undefined);
      }
      await restoreOrderStatusRepo(db, order.orderNo, order.status).catch(() => undefined);
    }
    throw err;
  }

  if (finalStatus === 'delivered' || finalStatus === 'paid') {
    await settleAffiliateRewardForOrder(env, order.orderNo).catch(() => undefined);
    const brandName = await resolveSiteBrandName(db, order.agentId ?? 0);
    await dispatchOrderDeliveryEmail(env, {
      ownerAgentId: order.agentId ?? 0,
      brandName,
      toEmail: order.contactEmail,
      orderNo: order.publicOrderNo || order.orderNo,
      productTitle: order.productTitle,
      specName: order.specName,
      quantity: qty,
      totalAmount: order.totalAmount,
      deliveredPayload: deliveredPlain,
      warrantySummary: order.warrantySummary || undefined,
      lookupUrl: order.lookupUrl || `${originUrl}/orders`,
      scene: 'order_delivery',
    }).catch(() => undefined);
  }

  await recordAdminAudit(db, actor, {
    action: options.actionName,
    targetType: 'order',
    targetId: order.id,
    summary: `订单 ${order.orderNo} 执行${manualText ? '人工发货' : '审核自动发卡'}（${order.status} → ${finalStatus}）${options.note ? `：${options.note}` : ''}`,
    before: { status: order.status },
    after: { status: finalStatus, manual: Boolean(manualText) },
  });

  return { ok: true, status: finalStatus, delivered_payload: deliveredPlain };
}

/** 风控待审订单一键放行并立即自动发卡 */
export async function approveRiskOrder(
  env: Env,
  actor: AuditActorContext,
  orderNo: string,
  originUrl: string,
  note?: string
) {
  return executeAdminOrderFulfill(env, actor, orderNo, originUrl, {
    allowedStatuses: ['risk_review'],
    note: note || '风控人工审核通过放行',
    actionName: 'order.approve_risk',
  });
}

/** 人工发货交付 / 支付掉单人工核账补单 */
export async function manualConfirmAdminOrder(
  env: Env,
  actor: AuditActorContext,
  orderNo: string,
  originUrl: string,
  input: AdminManualConfirmOrderInput
) {
  return executeAdminOrderFulfill(env, actor, orderNo, originUrl, {
    allowedStatuses: ['pending_payment', 'expired', 'paid', 'fulfillment_failed', 'risk_review'],
    manualPayload: input.manual_payload,
    note: input.note || '总控人工发货/掉单补单',
    actionName: 'order.manual_confirm',
  });
}

export { exportAvailableProductCardsTxt, lookupAdminCardsByContent } from './admin.cards-tools.service';
