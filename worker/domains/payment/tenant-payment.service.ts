import { roundCurrency } from '@shared/domain/money';
import {
  parsePaymentFeeRatePct,
  paymentPluginPublicFields,
  paymentPluginSecretFields,
} from '@shared/domain/payment-plugin-settings';
import type { Env } from '../../env';
import { sealDeliveryPayload } from '../../infra/credential-storage';
import { type AppDatabase, createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { sendQueuedOrderEmails } from '../../infra/mail.outbox';
import { dispatchOpsNotification } from '../../infra/notify';
import {
  parsePaymentPluginConfig,
  sealPaymentPluginCredential,
} from '../../infra/payment-credential-storage';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import {
  accountCanPost,
  commitWalletEvent,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';
import type { ActiveAgentContext } from '../agent/agent.guard';
import { getAgentLineageNode, settleRecursiveOrderProfits } from '../agent/settlement.service';
import { checkSpecAvailability, executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import {
  findIntentPayloadJsonByNoRepo,
  findOrderByNo,
  findProductById,
  findTenantPaymentPluginRepo,
  isTenantPaymentPluginEnabledRepo,
  listEnabledTenantPaymentPluginsRepo,
  listTenantPaymentPluginsRepo,
  lockAwaitingAgentFundingCasRepo,
  markTenantOrderFulfillFailedRepo,
  markTenantOrderFulfillResultRepo,
  revertAwaitingAgentFundingCasRepo,
  updateOrderFulfillmentResult,
  upsertTenantPaymentPluginRepo,
} from './payment.order.repo';
import type { PaymentFulfillLease } from './payment.repo';
import { refundDirectCollectFloorAtomicRepo } from './payment-posting.repo';

const TENANT_SUPPORTED_PLUGINS = [
  { id: 'epay', name: '易支付网关（直收）', description: '分站自有易支付商户直收（支付宝/微信）' },
  { id: 'alipay_f2f', name: '支付宝当面付（直收）', description: '分站自有支付宝当面付扫码直收' },
  { id: 'stripe', name: 'Stripe 国际卡（直收）', description: '分站自有 Stripe Checkout 直收' },
  { id: 'usdt_trc20', name: 'USDT-TRC20（直收）', description: '分站自有 TRC20 收款地址链上直收' },
] as const;

function assertOwnPaymentAllowed(ctx: ActiveAgentContext): void {
  if (!ctx.tenant.capabilities?.allow_own_payment) {
    throw Errors.forbidden('当前分站尚未获平台授权开通「自有收款渠道」功能');
  }
}

export async function listAgentPaymentPlugins(env: Env, ctx: ActiveAgentContext) {
  assertOwnPaymentAllowed(ctx);
  const db = createDb(env.DB);
  const rows = await listTenantPaymentPluginsRepo(db, ctx.agent.id);
  const byId = new Map(rows.map((r) => [r.pluginId, r]));

  return {
    plugins: TENANT_SUPPORTED_PLUGINS.map((meta) => {
      const row = byId.get(meta.id);
      const config = parsePaymentPluginConfig(row?.configJson || '{}');
      const publicFields = paymentPluginPublicFields[meta.id] || [];
      const secretFields = paymentPluginSecretFields[meta.id] || [];
      return {
        id: meta.id,
        name: meta.name,
        description: meta.description,
        enabled: row?.enabled ?? 0,
        config_json: JSON.stringify(
          Object.fromEntries(
            publicFields.map((field) => [
              field,
              ['string', 'number', 'boolean'].includes(typeof config[field]) ? config[field] : '',
            ])
          )
        ),
        secrets_configured: Object.fromEntries(
          secretFields.map((field) => [
            field,
            typeof config[field] === 'string' && Boolean(config[field].trim()),
          ])
        ),
        updated_at: row?.updatedAt || '',
      };
    }),
  };
}

export async function updateAgentPaymentPlugin(
  env: Env,
  ctx: ActiveAgentContext,
  pluginId: string,
  body: { enabled?: boolean; config?: Record<string, unknown> }
) {
  assertOwnPaymentAllowed(ctx);
  if (!TENANT_SUPPORTED_PLUGINS.some((p) => p.id === pluginId)) {
    throw Errors.validation(`不支持的分站自有收款通道：${pluginId}`);
  }
  const db = createDb(env.DB);
  const existingRow = await findTenantPaymentPluginRepo(db, ctx.agent.id, pluginId);

  const prevCfg = parsePaymentPluginConfig(existingRow?.configJson || '{}');
  const nextCfg: Record<string, unknown> = { ...prevCfg };
  const secretFields = paymentPluginSecretFields[pluginId] || [];
  if (body.config && typeof body.config === 'object') {
    for (const [k, v] of Object.entries(body.config)) {
      if (v === undefined || v === null) continue;
      if (secretFields.includes(k)) {
        const strVal = typeof v === 'string' ? v.trim() : '';
        if (!strVal) continue;
        nextCfg[k] = await sealPaymentPluginCredential(env, pluginId, k, strVal);
        continue;
      }
      nextCfg[k] = v;
    }
  }
  const enabledVal = body.enabled !== undefined ? (body.enabled ? 1 : 0) : (existingRow?.enabled ?? 0);

  await upsertTenantPaymentPluginRepo(db, {
    ownerAgentId: ctx.agent.id,
    pluginId,
    enabled: enabledVal,
    configJson: JSON.stringify(nextCfg),
  });

  return { ok: true };
}

/** 列出指定分站当前已启用的自有收款通道（用于前台展示，含公开买家手续费率） */
export async function listEnabledTenantPaymentMethods(db: AppDatabase, agentId: number) {
  const rows = await listEnabledTenantPaymentPluginsRepo(db, agentId);
  const byId = new Map(rows.map((r) => [r.pluginId, r.configJson]));
  return TENANT_SUPPORTED_PLUGINS.filter((m) => byId.has(m.id)).map((m) => ({
    id: m.id,
    name: m.name.replace('（直收）', ''),
    description: m.description,
    enabled: 1,
    is_tenant_own: true,
    fee_rate_pct: parsePaymentFeeRatePct(byId.get(m.id)),
  }));
}

export async function isTenantPaymentPluginEnabled(
  db: AppDatabase,
  agentId: number,
  pluginId: string
): Promise<boolean> {
  return isTenantPaymentPluginEnabledRepo(db, agentId, pluginId);
}

/**
 * 分站自有收款售出平台代销商品（两阶段分离第一阶段）：
 * 仅原子从分站站长钱包扣除拿货底价（严防负余额、防重扣幂等），不提前派发上级极差；
 * 上级极差在确认发卡/交付后再按 b2b_api 结算，若发生并发缺货则原子退还底价。
 */
export async function deductAgentDirectCollectFloorAtomic(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    sellingAgentId: number;
    baseMainTotal: number;
    totalAmount: number;
  }
): Promise<{ funded: boolean; floorAmount: number; sellerUserId: number }> {
  const seller = await getAgentLineageNode(env, params.sellingAgentId);
  if (seller?.status !== 'active') {
    return { funded: false, floorAmount: params.baseMainTotal, sellerUserId: seller?.user_id ?? 0 };
  }
  const floorAmount = roundCurrency(params.baseMainTotal * Number(seller.discount_rate));
  if (floorAmount <= 0) return { funded: true, floorAmount: 0, sellerUserId: seller.user_id };

  const debit = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('direct-collect-floor', params.orderNo),
      amount: floorAmount,
      when: accountCanPost(db, seller.user_id, -floorAmount),
    },
    (owned) =>
      walletPosting(db, owned, {
        userId: seller.user_id,
        type: 'order_pay',
        amount: -floorAmount,
        refNo: params.orderNo,
        note: `分站自有收款代销拿货底价扣款（${params.orderNo}）`,
      })
  );

  if (!debit.applied && debit.amount === null) {
    return { funded: false, floorAmount, sellerUserId: seller.user_id };
  }

  return { funded: true, floorAmount, sellerUserId: seller.user_id };
}

/** 结算分站直收平台代销商品的上级极差（两阶段分离第二阶段：仅在确认已交付/待人工发货时按实扣底价派发） */
export async function settleDirectCollectUpstreamProfits(
  env: Env,
  params: {
    orderNo: string;
    sellingAgentId: number;
    baseMainTotal: number;
    floorAmount: number;
    unitMainPrice?: number;
    quantity?: number;
  }
): Promise<number> {
  if (params.floorAmount <= 0) return 0;
  const settled = await settleRecursiveOrderProfits({
    env,
    orderNo: params.orderNo,
    sellingAgentId: params.sellingAgentId,
    baseMainTotal: params.baseMainTotal,
    totalAmount: params.floorAmount,
    mode: 'b2b_api',
    ...(params.unitMainPrice !== undefined ? { unitMainPrice: params.unitMainPrice } : {}),
    ...(params.quantity !== undefined ? { quantity: params.quantity } : {}),
  });
  return settled.totalSettledToChain;
}

/** 异步回调履约前检查：分站直收平台商品时原子扣拿货底价，不足则挂起 awaiting_agent_funding */
export async function ensureDirectCollectFloorFunded(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    sellingAgentId: number;
    baseMainTotal: number;
    totalAmount: number;
    lease: PaymentFulfillLease;
    renewLease: () => Promise<void>;
  }
): Promise<boolean> {
  const funding = await deductAgentDirectCollectFloorAtomic(env, db, params);
  if (funding.funded) return true;
  await params.renewLease();
  await updateOrderFulfillmentResult(
    db,
    params.orderNo,
    {
      status: 'awaiting_agent_funding',
      deliveredPayload: '',
      commissionAmount: 0,
      fulfillmentSource: 'local',
      upstreamSourceId: null,
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      upstreamStatus: 'none',
      upstreamError: `分站站长平台余额不足以支付拿货底价 ¥${funding.floorAmount.toFixed(2)}，等待充值补扣发卡`,
    },
    params.lease
  );
  void dispatchOpsNotification(env, 'upstream_alert', '分站直收订单因站长余额不足暂停履约', [
    `订单号：${params.orderNo} · 分站 #${params.sellingAgentId}`,
    `需扣拿货底价：¥${funding.floorAmount.toFixed(2)}`,
  ]);
  return false;
}

/** 分站站长充值余额后，针对 awaiting_agent_funding 订单一键补扣底价并自动发卡交付 */
export async function retryAgentOrderFunding(
  env: Env,
  ctx: ActiveAgentContext,
  orderNo: string,
  originUrl: string
) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order || order.agentId !== ctx.agent.id) {
    throw Errors.notFound('未找到该分站订单');
  }
  if (order.status !== 'awaiting_agent_funding') {
    throw Errors.conflict(`该订单当前状态为 ${order.status}，无需补扣底价`);
  }
  const product = await findProductById(db, order.productId);
  if (!product) throw Errors.notFound('关联商品不存在');

  const specs = safeJsonParse<Array<{ id: string; name: string; price: number }>>(
    product.specsJson || '[]',
    []
  );
  const selectedSpec = specs.find((s) => s.id === (order.specId || 'default')) ??
    specs[0] ?? { id: order.specId || 'default', name: order.specName || '标准版', price: product.basePrice };
  const qty = Math.max(1, Number(order.quantity || 1));

  // 使用下单时固化的主站单价快照，防止主站后续改价导致站长补扣底价漂移
  const intentPayloadJson = order.paymentIntentNo
    ? await findIntentPayloadJsonByNoRepo(db, order.paymentIntentNo)
    : null;
  const intentPayload = safeJsonParse<{ fulfillment?: { mainUnitPrice?: number } }>(
    intentPayloadJson || '{}',
    {}
  );
  const snapUnit = intentPayload.fulfillment?.mainUnitPrice;
  const mainUnitPrice = typeof snapUnit === 'number' && snapUnit > 0 ? snapUnit : selectedSpec.price;
  const baseMainTotal = roundCurrency(mainUnitPrice * qty);

  // 先 CAS 锁定 awaiting_agent_funding → processing 防并发双扣与双发
  if (!(await lockAwaitingAgentFundingCasRepo(db, order.orderNo))) {
    throw Errors.conflict('该订单正在补发处理中，请稍候刷新');
  }

  const funding = await deductAgentDirectCollectFloorAtomic(env, db, {
    orderNo: order.orderNo,
    sellingAgentId: ctx.agent.id,
    baseMainTotal,
    totalAmount: order.totalAmount,
  });
  if (!funding.funded) {
    // 余额不足：安全回退订单状态至 awaiting_agent_funding，等待充值后重试
    await revertAwaitingAgentFundingCasRepo(db, order.orderNo);
    throw Errors.insufficientBalance(
      `您的平台钱包余额仍不足以支付拿货底价 ¥${funding.floorAmount.toFixed(2)}，请先充值后再试`
    );
  }

  const availability = await checkSpecAvailability(env, {
    productId: product.id,
    productOwnerAgentId: product.ownerAgentId,
    spec: selectedSpec,
    specsCount: specs.length,
    quantity: qty,
    stockMode: product.stockMode || 'cards',
    deliveryType: product.deliveryType || 'auto',
    manualStock: product.manualStock || 0,
    seatTotal: product.seatTotal || 5,
    seatUsed: product.seatUsed || 0,
  });

  const fulfill = await executeUnifiedFulfillment(env, {
    orderNo: order.orderNo,
    channel: 'web',
    paymentMethod: order.paymentMethod || 'epay',
    productId: product.id,
    productOwnerAgentId: product.ownerAgentId,
    productTitle: order.productTitle,
    spec: selectedSpec,
    specsCount: specs.length,
    quantity: qty,
    stockMode: product.stockMode || 'cards',
    deliveryType: product.deliveryType || 'auto',
    contactEmail: order.contactEmail,
    totalAmount: order.totalAmount,
    originUrl,
    customInputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
    availability,
  });

  if (!fulfill.ok) {
    // 补扣后遇到并发缺货：立即原子退还刚刚扣除的站长拿货底价，再标记履约失败
    if (funding.floorAmount > 0 && funding.sellerUserId > 0) {
      await refundDirectCollectFloorAtomicRepo(db, {
        orderNo: order.orderNo,
        sellingUserId: funding.sellerUserId,
      });
    }
    await markTenantOrderFulfillFailedRepo(db, order.orderNo, fulfill.conflictError || '补发时库存不足');
    throw Errors.conflict(fulfill.conflictError || '补发时库存不足，已自动退还拿货底价');
  }

  let commissionAmount = 0;
  if (
    (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') &&
    product.ownerAgentId === 0 &&
    funding.floorAmount > 0
  ) {
    commissionAmount = await settleDirectCollectUpstreamProfits(env, {
      orderNo: order.orderNo,
      sellingAgentId: ctx.agent.id,
      baseMainTotal,
      floorAmount: funding.floorAmount,
      unitMainPrice: mainUnitPrice,
      quantity: qty,
    });
  }

  await markTenantOrderFulfillResultRepo(db, order.orderNo, {
    status: fulfill.orderStatus,
    commissionAmount,
    deliveredPayload: await sealDeliveryPayload(env, order.orderNo, fulfill.deliveredLines.join('\n')),
    fulfillmentSource: fulfill.fulfillmentSource,
    upstreamSourceId: fulfill.upstreamSourceId,
    upstreamOrderNo: fulfill.upstreamOrderNo,
    upstreamCostTotal: fulfill.upstreamCostTotal,
    upstreamStatus: fulfill.upstreamStatus,
    upstreamError: fulfill.upstreamError,
  });

  if (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') {
    await settleAffiliateRewardForOrder(env, order.orderNo).catch(() => undefined);
    if (order.publicOrderNo) {
      await sendQueuedOrderEmails(env, order.agentId ?? 0, order.publicOrderNo).catch(() => undefined);
    }
  }

  void dispatchOpsNotification(env, 'new_order', '分站待补款订单已完成补扣发卡', [
    `订单号：${order.orderNo}`,
    `分站：@${ctx.agent.slug}`,
    `扣除拿货底价：¥${funding.floorAmount.toFixed(2)}`,
    `状态：${fulfill.orderStatus}`,
  ]);

  return { ok: true, status: fulfill.orderStatus };
}
