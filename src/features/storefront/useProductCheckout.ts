import { BUSINESS_LIMITS } from '@shared/constants/limits';
import type { StorefrontCheckoutPreviewDto } from '@shared/contracts/storefront.contract';
import { resolveFlashSaleSpecUnitPrice } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import { computePaymentFee } from '@shared/domain/payment-plugin-settings';
import { normalizeTierPricingRules, resolveEffectiveUnitPrice } from '@shared/domain/pricing';
import { type SetStateAction, useEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError, getCurrentHostScope } from '../../api/http';
import type { CheckoutResult } from '../../api/orders.api';
import { fmt } from '../../i18n';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { toast } from '../../lib/toast';
import { useCreateOrderMutation, useRecoverCheckoutMutation } from '../../queries/orders.queries';
import {
  useCheckoutPreviewMutation,
  useRestockSubscribeMutation,
  useValidateCouponMutation,
} from '../../queries/storefront.queries';
import type { BootstrapPayload, OrderRecord, PaymentIntentInfo, Product, UserProfile } from '../../types';
import { getStorefrontAgentRate } from './agent-pricing';

/** 统一在订单支付/交付后推送全局气泡提示，并附带「我的订单」或「查单」快捷入口 */
export function notifyOrderCompletionToast(
  order: OrderRecord,
  opts: {
    isSignedIn: boolean;
    sf: ReturnType<typeof useStorefrontI18n>;
  }
) {
  const { isSignedIn, sf } = opts;
  const orderNo = order.public_order_no || order.order_no;
  const action = {
    label: isSignedIn ? sf.checkoutViewMyOrders : sf.checkoutViewLookup,
    to: isSignedIn ? '/account/orders' : '/orders',
  };

  if (order.status === 'delivered') {
    const md = order.mail_delivery;
    if (md?.status === 'sent') {
      toast.success(fmt(sf.checkoutMailDeliveredToast, { orderNo, email: order.contact_email }), {
        durationMs: 6500,
        action,
      });
      return;
    }
    if (md?.status === 'pending') {
      toast.success(fmt(sf.checkoutMailQueuedToast, { orderNo, email: order.contact_email }), {
        durationMs: 6500,
        action,
      });
      return;
    }
    toast.success(fmt(sf.checkoutDoneNoMailToast, { orderNo }), { durationMs: 5500, action });
    if (md?.status === 'disabled') {
      toast.warning(sf.mailStatusDisabled, { durationMs: 6500, action });
    }
    return;
  }

  toast.info(fmt(sf.checkoutProcessingToast, { orderNo }), { durationMs: 6000, action });
}

/** 抽离商品详情页结账表单的计算定价、优惠券/推广金与提交状态逻辑 */
export function useProductCheckout({
  product,
  bootstrap,
  user,
  initialSpecId,
  accessCode,
  initialGroupBuyCode,
  paidResetSignal = 0,
  onDelivered,
  onRequirePayment,
}: {
  product: Product;
  bootstrap: BootstrapPayload | null;
  user: UserProfile | null;
  initialSpecId?: string;
  accessCode?: string;
  initialGroupBuyCode?: string;
  paidResetSignal?: number;
  onDelivered: (order: OrderRecord, balance?: number) => void;
  onRequirePayment: (intent: PaymentIntentInfo) => void;
}) {
  const sf = useStorefrontI18n();
  const createOrderMutation = useCreateOrderMutation();
  const recoverCheckoutMutation = useRecoverCheckoutMutation();
  const validateCouponMutation = useValidateCouponMutation();
  const checkoutPreviewMutation = useCheckoutPreviewMutation();
  const restockSubscribeMutation = useRestockSubscribeMutation();
  const [selectedSpecId, setSelectedSpecId] = useState<string>(() => {
    if (initialSpecId && product.specs.some((s) => s.id === initialSpecId)) return initialSpecId;
    return product.specs[0]?.id || '';
  });
  const [groupBuyMode, setGroupBuyMode] = useState<'regular' | 'start' | 'join'>(() =>
    product.group_buy?.enabled && initialGroupBuyCode ? 'join' : 'regular'
  );
  const [groupBuyCode, setGroupBuyCode] = useState<string>(initialGroupBuyCode || '');
  const [selectedCardId, setSelectedCardId] = useState<number | null>(null);
  const [cardSelectFee, setCardSelectFee] = useState(0);
  const minBuyQty =
    groupBuyMode !== 'regular' || selectedCardId !== null
      ? 1
      : Math.max(1, Number(product.min_quantity || 1));
  const [quantity, setQuantity] = useState(minBuyQty);
  const [contactEmail, setContactEmail] = useState(user?.email || '');
  const [queryPassword, setQueryPassword] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<string>(__ACCTHUB_SANDBOX__ ? 'demo_instant' : '');
  const [usePromoBalance, setUsePromoBalance] = useState(false);
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const checkoutKey = `accthub.checkout.${getCurrentHostScope()}.${user?.id ?? 'guest'}.${product.id}`;
  const [canRecover, setCanRecover] = useState(() => Boolean(readCheckoutProof(checkoutKey)));
  const proofRef = useRef<{ scope: string; proof: CheckoutProof } | null>(null);
  const checkoutBusy = useRef(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileReset, setTurnstileReset] = useState(0);

  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState<{
    code: string;
    name: string;
    discount_amount: number;
  } | null>(null);
  const [couponError, setCouponError] = useState('');
  const [validatingCoupon, setValidatingCoupon] = useState(false);

  const [restockEmail, setRestockEmail] = useState(user?.email || '');
  const [restockDoneMsg, setRestockDoneMsg] = useState('');
  const [restockLoading, setRestockLoading] = useState(false);

  // 跟踪系统首次自动选定默认支付方式、自动回填用户邮箱与同实例切换商品重置，避免异步初始化或参数重置误删断点恢复 proof
  const autoFilledEmailRef = useRef<string | null>(null);
  const hasResolvedInitialPaymentRef = useRef(false);
  const autoInitPaymentRef = useRef<string | null>(null);
  const prevProductIdRef = useRef(product.id);
  const pendingAutoResetRef = useRef<(Partial<CheckoutParamsSnapshot> & { scope: string }) | null>(null);

  useEffect(() => {
    if (prevProductIdRef.current === product.id) return;
    prevProductIdRef.current = product.id;

    const nextSpecId =
      initialSpecId && product.specs.some((s) => s.id === initialSpecId)
        ? initialSpecId
        : product.specs[0]?.id || '';
    const nextGroupBuyMode: 'regular' | 'start' | 'join' =
      product.group_buy?.enabled && initialGroupBuyCode ? 'join' : 'regular';
    const nextGroupBuyCode = initialGroupBuyCode || '';
    const nextMinQty = nextGroupBuyMode !== 'regular' ? 1 : Math.max(1, Number(product.min_quantity || 1));
    const nextSpec = product.specs.find((s) => s.id === nextSpecId) || product.specs[0] || null;
    const nextSpecStock = resolveSpecStock(product, nextSpec);
    const nextMaxCap =
      Number(product.max_quantity || 0) > 0
        ? Math.min(BUSINESS_LIMITS.MAX_ORDER_QUANTITY, Number(product.max_quantity))
        : BUSINESS_LIMITS.MAX_ORDER_QUANTITY;
    const nextMaxQty =
      nextGroupBuyMode !== 'regular'
        ? 1
        : Math.max(nextMinQty, Math.min(nextMaxCap, nextSpecStock || nextMaxCap));
    const nextQuantity = nextSpecStock > 0 && nextMinQty > nextMaxQty ? nextMaxQty : nextMinQty;

    proofRef.current = null;
    hasResolvedInitialPaymentRef.current = false;
    autoInitPaymentRef.current = null;
    pendingAutoResetRef.current = {
      scope: checkoutKey,
      specId: nextSpecId,
      quantity: nextQuantity,
      groupBuyMode: nextGroupBuyMode,
      groupBuyCode: nextGroupBuyCode,
      selectedCardId: null,
      appliedCouponCode: '',
      queryPassword: '',
      usePromoBalance: false,
      customInputsJson: '[]',
    };

    setSelectedSpecId(nextSpecId);
    setGroupBuyMode(nextGroupBuyMode);
    setGroupBuyCode(nextGroupBuyCode);
    setSelectedCardId(null);
    setCardSelectFee(0);
    setQuantity(nextQuantity);
    setQueryPassword('');
    setUsePromoBalance(false);
    setCustomInputs({});
    setSubmitError('');
    setCouponInput('');
    setAppliedCoupon(null);
    setCouponError('');
    setRestockDoneMsg('');
    setTurnstileToken('');
    setTurnstileReset((n) => n + 1);
    setCanRecover(Boolean(readCheckoutProof(checkoutKey)));
  }, [checkoutKey, initialGroupBuyCode, initialSpecId, product]);

  useEffect(() => {
    if (pendingAutoResetRef.current?.scope === checkoutKey) return;
    if (product.specs.length > 0 && !product.specs.some((s) => s.id === selectedSpecId)) {
      setSelectedSpecId(product.specs[0].id);
    }
  }, [checkoutKey, product.specs, selectedSpecId]);

  const userEmail = user?.email || '';
  useEffect(() => {
    if (!userEmail) return;
    setContactEmail((prev) => {
      if (prev) return prev;
      autoFilledEmailRef.current = userEmail;
      return userEmail;
    });
    setRestockEmail((prev) => prev || userEmail);
  }, [userEmail]);

  const activeSpec = useMemo(
    () => product.specs.find((s) => s.id === selectedSpecId) || product.specs[0] || null,
    [product.specs, selectedSpecId]
  );

  const activeSpecStock = useMemo(() => resolveSpecStock(product, activeSpec), [product, activeSpec]);

  const productMaxCap =
    Number(product.max_quantity || 0) > 0
      ? Math.min(BUSINESS_LIMITS.MAX_ORDER_QUANTITY, Number(product.max_quantity))
      : BUSINESS_LIMITS.MAX_ORDER_QUANTITY;
  const maxBuyQty =
    groupBuyMode !== 'regular' || selectedCardId !== null
      ? 1
      : Math.max(minBuyQty, Math.min(productMaxCap, activeSpecStock || productMaxCap));
  useEffect(() => {
    if (pendingAutoResetRef.current?.scope === checkoutKey) return;
    if (quantity < minBuyQty) setQuantity(minBuyQty);
    else if (activeSpecStock > 0 && quantity > maxBuyQty) setQuantity(maxBuyQty);
  }, [activeSpecStock, checkoutKey, maxBuyQty, minBuyQty, quantity]);

  const agentRate = getStorefrontAgentRate(user, bootstrap?.tenant);
  const userIsAgent = agentRate !== null;
  const agentTier = userIsAgent ? user?.agent_tier : null;
  const retailUnitPrice = activeSpec ? activeSpec.price : product.price;
  const isFlashActive = product.flash_sale?.status === 'active' && Boolean(product.flash_sale.price);
  const isSubAgentSite = Boolean(bootstrap?.tenant.isSubAgent);
  // 秒杀活跃期商品展示价已被后端替换为秒杀价，计算阶梯价与会员折算基数时优先使用后端下发的秒杀前零售价 pre_flash_price
  const preFlashRetailUnit = isFlashActive
    ? (activeSpec?.pre_flash_price ??
      (activeSpec ? undefined : product.pre_flash_price) ??
      (isSubAgentSite
        ? (activeSpec?.original_price ?? product.original_price ?? retailUnitPrice)
        : (activeSpec?.base_price ?? product.base_price)))
    : retailUnitPrice;
  const tierRules = useMemo(
    () => (userIsAgent || !isSubAgentSite ? normalizeTierPricingRules(product.tier_pricing) : []),
    [product.tier_pricing, userIsAgent, isSubAgentSite]
  );

  const bulkTierUnitPrices = activeSpec?.bulk_tier_unit_prices ?? product.bulk_tier_unit_prices;
  const bulkBaseUnit = userIsAgent ? (activeSpec?.base_price ?? product.base_price) : preFlashRetailUnit;
  const unitEval = useMemo(() => {
    return resolveEffectiveUnitPrice({
      retailUnitPrice: bulkBaseUnit,
      quantity,
      tiers: tierRules,
      agentDiscountRate: agentRate,
      tierUnitPrices: bulkTierUnitPrices,
    });
  }, [agentRate, bulkBaseUnit, bulkTierUnitPrices, quantity, tierRules]);
  const bulkDisplayTiers = tierRules.map((tier) => {
    const unitPrice = bulkTierUnitPrices?.[tier.min_qty];
    return unitPrice === undefined || bulkBaseUnit <= 0
      ? tier
      : { ...tier, discount_rate: unitPrice / bulkBaseUnit };
  });

  // 秒杀价与阶梯/代理价按与后端 orders.pricing.ts 一致的择优规则取最小值
  const regularUnitCandidate = isFlashActive
    ? Math.min(unitEval.unitPrice, retailUnitPrice)
    : unitEval.unitPrice;
  // 多规格会员价优先采用后端下发的规格级会员价（已按分站拿货底价钳位），否则按与后端一致的基准比例缩放规则计算
  const memberUnitPrice =
    user && product.member_price && product.member_price > 0
      ? activeSpec?.member_price != null && activeSpec.member_price > 0
        ? activeSpec.member_price
        : resolveFlashSaleSpecUnitPrice({
            baseProductPrice: product.base_price > 0 ? product.base_price : preFlashRetailUnit,
            specRetailPrice: preFlashRetailUnit,
            flashSalePrice: product.member_price,
            specsCount: product.specs.length,
          })
      : null;
  const memberUnitCandidate =
    memberUnitPrice !== null ? Math.min(regularUnitCandidate, memberUnitPrice) : regularUnitCandidate;
  const unitPrice =
    groupBuyMode !== 'regular' && product.group_buy?.enabled && product.group_buy.price
      ? product.group_buy.price
      : memberUnitCandidate;
  const effectiveSelectFee = selectedCardId !== null && groupBuyMode === 'regular' ? cardSelectFee : 0;
  const preCouponTotal = Number((unitPrice * quantity + effectiveSelectFee).toFixed(2));
  const isPrivateProduct = Boolean(
    product.is_private || (product.owner_agent_id && product.owner_agent_id > 0)
  );
  const availablePromo = isPrivateProduct ? 0 : Number(user?.promo_balance || 0);
  const shouldUseServerCheckoutPreview =
    isSubAgentSite &&
    !isPrivateProduct &&
    (Boolean(appliedCoupon?.code) || (usePromoBalance && Boolean(user) && availablePromo >= 0.01));
  const effectiveGroupBuyMode = groupBuyMode === 'regular' ? undefined : groupBuyMode;
  const effectiveGroupBuyCode = groupBuyMode === 'join' ? groupBuyCode.trim() || undefined : undefined;
  const previewRequestPayload = useMemo(
    () => ({
      product_id: product.id,
      spec_id: activeSpec?.id,
      quantity,
      coupon_code: appliedCoupon?.code || undefined,
      use_promo_balance: Boolean(usePromoBalance),
      selected_card_id: groupBuyMode === 'regular' ? (selectedCardId ?? undefined) : undefined,
      group_buy_mode: effectiveGroupBuyMode,
      group_buy_code: effectiveGroupBuyCode,
    }),
    [
      product.id,
      activeSpec?.id,
      quantity,
      appliedCoupon?.code,
      usePromoBalance,
      groupBuyMode,
      selectedCardId,
      effectiveGroupBuyMode,
      effectiveGroupBuyCode,
    ]
  );
  const previewSignature = useMemo(
    () =>
      JSON.stringify({
        ...previewRequestPayload,
        userId: user?.id ?? null,
        promoBalance: availablePromo,
      }),
    [previewRequestPayload, user?.id, availablePromo]
  );
  const [serverPreview, setServerPreview] = useState<{
    signature: string;
    data: StorefrontCheckoutPreviewDto;
  } | null>(null);
  const latestPreviewSignatureRef = useRef(previewSignature);
  latestPreviewSignatureRef.current = previewSignature;
  const checkoutPreviewMutateRef = useRef(checkoutPreviewMutation.mutateAsync);
  checkoutPreviewMutateRef.current = checkoutPreviewMutation.mutateAsync;

  useEffect(() => {
    if (!shouldUseServerCheckoutPreview) {
      setServerPreview(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const reqSig = previewSignature;
      void checkoutPreviewMutateRef
        .current(previewRequestPayload)
        .then((res) => {
          if (cancelled || latestPreviewSignatureRef.current !== reqSig) return;
          if (previewRequestPayload.coupon_code && !res.coupon_valid && res.coupon_error) {
            setAppliedCoupon(null);
            setCouponError(res.coupon_error);
          }
          setServerPreview({ signature: reqSig, data: res });
        })
        .catch(() => {
          // 离线或无服务端单元测试环境下静默回退本地计算，避免阻断表单交互
          if (!cancelled && latestPreviewSignatureRef.current === reqSig) {
            setServerPreview(null);
          }
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [shouldUseServerCheckoutPreview, previewRequestPayload, previewSignature]);

  const matchedServerPreview =
    shouldUseServerCheckoutPreview && serverPreview?.signature === previewSignature
      ? serverPreview.data
      : null;
  const couponOff = matchedServerPreview
    ? matchedServerPreview.coupon_discount
    : appliedCoupon
      ? Math.min(preCouponTotal - 0.01, appliedCoupon.discount_amount)
      : 0;
  const payableAfterCoupon = Math.max(0.01, Number((preCouponTotal - couponOff).toFixed(2)));
  const promoUsedPreview = matchedServerPreview
    ? matchedServerPreview.promo_used_amount
    : !isPrivateProduct && usePromoBalance && user && availablePromo >= 0.01
      ? Number(Math.min(payableAfterCoupon, availablePromo).toFixed(2))
      : 0;
  const totalAmount = matchedServerPreview
    ? matchedServerPreview.total_amount
    : Math.max(0, Number((payableAfterCoupon - promoUsedPreview).toFixed(2)));
  const totalSaved = Math.max(0, Number(((retailUnitPrice - unitPrice) * quantity + couponOff).toFixed(2)));
  const balanceInsufficient =
    paymentMethod === 'balance' && user && totalAmount > 0 && user.balance < totalAmount;

  useEffect(() => {
    void selectedSpecId;
    void quantity;
    setAppliedCoupon(null);
  }, [selectedSpecId, quantity]);

  const availablePayments = useMemo(() => {
    if (isPrivateProduct) {
      const own = bootstrap?.tenant_payment_methods ?? [];
      return own.length > 0
        ? own
        : (bootstrap?.payment_methods ?? []).filter((m) => Boolean(m.is_tenant_own));
    }
    return (bootstrap?.payment_methods ?? []).filter(
      (m) =>
        !m.is_tenant_own &&
        (m.id !== 'balance' || Boolean(user)) &&
        (__ACCTHUB_SANDBOX__ || !['demo_instant', 'alipay_demo', 'wechat_demo'].includes(m.id))
    );
  }, [bootstrap?.payment_methods, bootstrap?.tenant_payment_methods, isPrivateProduct, user]);

  const selectedPaymentObj = availablePayments.find((p) => p.id === paymentMethod) ?? null;
  const paymentFeeRatePct =
    paymentMethod === 'balance' || paymentMethod === 'demo_instant'
      ? 0
      : Number(selectedPaymentObj?.fee_rate_pct || 0);
  const paymentFeeAmount = computePaymentFee(totalAmount, paymentFeeRatePct);
  const payableWithFee = roundCurrency(totalAmount + paymentFeeAmount);

  useEffect(() => {
    setCanRecover(Boolean(readCheckoutProof(checkoutKey)));
  }, [checkoutKey]);

  useEffect(() => {
    if (availablePayments.length === 0) return;
    if (availablePayments.some((p) => p.id === paymentMethod)) {
      hasResolvedInitialPaymentRef.current = true;
      return;
    }
    // 优先默认选择已启用的真实在线收单网关，仅在无真实网关时回退内置演示收银台
    const preferred =
      availablePayments.find((p) => p.id !== 'balance' && p.id !== 'demo_instant') ||
      availablePayments.find((p) => p.id !== 'balance') ||
      availablePayments[0];
    if (!hasResolvedInitialPaymentRef.current) {
      autoInitPaymentRef.current = preferred.id;
      hasResolvedInitialPaymentRef.current = true;
    }
    setPaymentMethod(preferred.id);
  }, [availablePayments, paymentMethod]);

  const handleApplyCoupon = async () => {
    if (!couponInput.trim()) return;
    setValidatingCoupon(true);
    setCouponError('');
    try {
      const res = await validateCouponMutation.mutateAsync({
        code: couponInput.trim(),
        subtotal: preCouponTotal,
        product_id: product.id,
        spec_id: activeSpec?.id,
        quantity,
        selected_card_id: groupBuyMode === 'regular' ? (selectedCardId ?? undefined) : undefined,
        use_promo_balance: usePromoBalance || undefined,
        group_buy_mode: effectiveGroupBuyMode,
        group_buy_code: effectiveGroupBuyCode,
      });
      setAppliedCoupon({
        code: res.coupon.code,
        name: res.coupon.name,
        discount_amount: res.discount_amount,
      });
      toast.success(
        fmt(sf.couponAppliedToast, {
          name: res.coupon.name,
          amount: res.discount_amount.toFixed(2),
        })
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : sf.errCouponInvalid;
      setAppliedCoupon(null);
      setCouponError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      setValidatingCoupon(false);
    }
  };

  const handleRestockSubscribe = async () => {
    const trimmedEmail = restockEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setSubmitError(sf.restockEmailInvalid);
      return;
    }
    setRestockLoading(true);
    setSubmitError('');
    try {
      const res = await restockSubscribeMutation.mutateAsync({
        product_id: product.id,
        spec_id: activeSpec?.id,
        email: trimmedEmail,
      });
      setRestockDoneMsg(res.message);
      toast.success(res.message || fmt(sf.restockDoneToast, { email: trimmedEmail }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : sf.errSubscribeFailed;
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      setRestockLoading(false);
    }
  };

  const getProof = () =>
    proofRef.current?.scope === checkoutKey ? proofRef.current.proof : readCheckoutProof(checkoutKey);

  const resetCheckoutProof = () => {
    proofRef.current = null;
    saveCheckoutProof(checkoutKey, null);
    setCanRecover(false);
  };

  const clearCheckout = () => {
    resetCheckoutProof();
    setSubmitError('');
  };

  // 当异步收银台支付完成并回调 onPaid 时，清除当前商品结账幂等凭据
  const lastPaidSignalRef = useRef(paidResetSignal);
  useEffect(() => {
    if (paidResetSignal > 0 && paidResetSignal !== lastPaidSignalRef.current) {
      lastPaidSignalRef.current = paidResetSignal;
      proofRef.current = null;
      saveCheckoutProof(checkoutKey, null);
      setCanRecover(false);
      setSubmitError('');
    }
  }, [checkoutKey, paidResetSignal]);

  // 变更任意影响后端幂等哈希的结账参数时，清理尚未成交的旧幂等凭据；系统首次初始化赋值除外
  const checkoutParamsSnapshotRef = useRef<CheckoutParamsSnapshot | null>(null);
  const appliedCouponCode = appliedCoupon?.code ?? '';
  const customInputsJson = JSON.stringify(
    Object.entries(customInputs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  useEffect(() => {
    const current: CheckoutParamsSnapshot = {
      scope: checkoutKey,
      specId: selectedSpecId,
      quantity,
      paymentMethod,
      groupBuyMode,
      groupBuyCode,
      selectedCardId,
      appliedCouponCode,
      contactEmail,
      queryPassword,
      usePromoBalance,
      customInputsJson,
    };
    const prev = checkoutParamsSnapshotRef.current;
    if (prev === null || prev.scope !== current.scope) {
      checkoutParamsSnapshotRef.current = current;
      if (prev !== null && proofRef.current?.scope !== current.scope) {
        proofRef.current = null;
      }
      const pendingReset = pendingAutoResetRef.current;
      if (pendingReset && pendingReset.scope === current.scope) {
        const alreadyAligned =
          current.specId === pendingReset.specId &&
          current.quantity === pendingReset.quantity &&
          current.groupBuyMode === pendingReset.groupBuyMode &&
          current.groupBuyCode === pendingReset.groupBuyCode &&
          current.selectedCardId === pendingReset.selectedCardId &&
          current.appliedCouponCode === pendingReset.appliedCouponCode &&
          current.queryPassword === pendingReset.queryPassword &&
          current.usePromoBalance === pendingReset.usePromoBalance &&
          current.customInputsJson === pendingReset.customInputsJson;
        if (alreadyAligned) {
          pendingAutoResetRef.current = null;
        }
      }
      return;
    }

    const autoReset =
      pendingAutoResetRef.current?.scope === current.scope ? pendingAutoResetRef.current : null;
    if (autoReset) {
      pendingAutoResetRef.current = null;
    }

    const paymentChanged =
      current.paymentMethod !== prev.paymentMethod && current.paymentMethod !== autoInitPaymentRef.current;
    if (
      current.paymentMethod !== prev.paymentMethod &&
      current.paymentMethod === autoInitPaymentRef.current
    ) {
      autoInitPaymentRef.current = null;
    }

    const emailChanged =
      current.contactEmail !== prev.contactEmail && current.contactEmail !== autoFilledEmailRef.current;
    if (current.contactEmail !== prev.contactEmail && current.contactEmail === autoFilledEmailRef.current) {
      autoFilledEmailRef.current = null;
    }

    const hasUserParamChange =
      paymentChanged ||
      emailChanged ||
      (current.specId !== prev.specId && current.specId !== autoReset?.specId) ||
      (current.quantity !== prev.quantity && current.quantity !== autoReset?.quantity) ||
      (current.groupBuyMode !== prev.groupBuyMode && current.groupBuyMode !== autoReset?.groupBuyMode) ||
      (current.groupBuyCode !== prev.groupBuyCode && current.groupBuyCode !== autoReset?.groupBuyCode) ||
      (current.selectedCardId !== prev.selectedCardId &&
        current.selectedCardId !== autoReset?.selectedCardId) ||
      (current.appliedCouponCode !== prev.appliedCouponCode &&
        current.appliedCouponCode !== autoReset?.appliedCouponCode) ||
      (current.queryPassword !== prev.queryPassword && current.queryPassword !== autoReset?.queryPassword) ||
      (current.usePromoBalance !== prev.usePromoBalance &&
        current.usePromoBalance !== autoReset?.usePromoBalance) ||
      (current.customInputsJson !== prev.customInputsJson &&
        current.customInputsJson !== autoReset?.customInputsJson);

    checkoutParamsSnapshotRef.current = current;
    if (hasUserParamChange) {
      proofRef.current = null;
      saveCheckoutProof(checkoutKey, null);
      setCanRecover(false);
    }
  }, [
    appliedCouponCode,
    checkoutKey,
    contactEmail,
    customInputsJson,
    groupBuyCode,
    groupBuyMode,
    paymentMethod,
    quantity,
    queryPassword,
    selectedCardId,
    selectedSpecId,
    usePromoBalance,
  ]);

  const acceptCheckout = (result: CheckoutResult) => {
    // 待付款的会话在关闭收银台和页面刷新后仍可恢复。
    if (!result.payment_intent || !['pending', 'paid'].includes(result.payment_intent.status)) {
      clearCheckout();
    }
    onDelivered(result.order, result.balance);
    if (result.payment_intent && ['pending', 'paid'].includes(result.payment_intent.status)) {
      onRequirePayment(result.payment_intent);
    } else {
      notifyOrderCompletionToast(result.order, {
        isSignedIn: Boolean(user),
        sf,
      });
    }
  };

  const handleRecoverCheckout = async () => {
    const proof = getProof();
    if (!proof || checkoutBusy.current) return;
    checkoutBusy.current = true;
    setSubmitting(true);
    setSubmitError('');
    toast.clearErrors();
    try {
      const result = await recoverCheckoutMutation.mutateAsync(proof);
      if (result.found) acceptCheckout(result);
      else {
        resetCheckoutProof();
        setSubmitError(sf.checkoutNotFound);
        toast.error(sf.checkoutNotFound, { alertRole: false });
      }
    } catch (err) {
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
        resetCheckoutProof();
      }
      const msg = err instanceof Error ? err.message : sf.errOrderFailed;
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      checkoutBusy.current = false;
      setSubmitting(false);
    }
  };

  const handleCheckout = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (checkoutBusy.current) return;
    const existingProof = getProof();
    if (!existingProof && activeSpecStock < quantity) {
      const msg = fmt(sf.errLowSpecStock, { stock: activeSpecStock });
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
      return;
    }
    if (!availablePayments.some((method) => method.id === paymentMethod)) {
      setSubmitError(sf.checkoutNoPayment);
      toast.error(sf.checkoutNoPayment, { alertRole: false });
      return;
    }
    checkoutBusy.current = true;
    setSubmitError('');
    toast.clearErrors();
    setSubmitting(true);
    const proof = existingProof ?? {
      idempotency_key: `ord_${crypto.randomUUID()}`,
      checkout_secret: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, '0')
      ).join(''),
    };
    proofRef.current = { scope: checkoutKey, proof };
    saveCheckoutProof(checkoutKey, proof);
    setCanRecover(true);
    try {
      const res = await createOrderMutation.mutateAsync({
        product_id: product.id,
        spec_id: activeSpec?.id,
        quantity,
        contact_email: contactEmail,
        query_password: queryPassword,
        payment_method: paymentMethod,
        coupon_code: appliedCoupon?.code,
        use_promo_balance: usePromoBalance || undefined,
        custom_inputs: customInputs,
        ...proof,
        turnstile_token: !user && turnstileToken ? turnstileToken : undefined,
        access_code: accessCode?.trim() || undefined,
        group_buy_mode: groupBuyMode === 'regular' ? undefined : groupBuyMode,
        group_buy_code: groupBuyMode === 'join' ? groupBuyCode.trim() || undefined : undefined,
        selected_card_id: groupBuyMode === 'regular' && selectedCardId ? selectedCardId : undefined,
      });
      acceptCheckout(res);
    } catch (err) {
      // HTTP 4xx 属于业务参数/库存/风控拒绝，必须清理当前未成单的幂等凭据以允许用户修正后重新下单
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
        resetCheckoutProof();
      }
      const msg = err instanceof Error ? err.message : sf.errOrderFailed;
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      checkoutBusy.current = false;
      setTurnstileToken('');
      setTurnstileReset((n) => n + 1);
      setSubmitting(false);
    }
  };

  const handleSetContactEmail = (next: SetStateAction<string>) => {
    autoFilledEmailRef.current = null;
    setContactEmail(next);
  };

  const handleSetPaymentMethod = (next: SetStateAction<string>) => {
    autoInitPaymentRef.current = null;
    hasResolvedInitialPaymentRef.current = true;
    setPaymentMethod(next);
  };

  return {
    selectedSpecId,
    setSelectedSpecId,
    groupBuyMode,
    groupBuyCode,
    selectGroupBuyMode: (nextMode: 'regular' | 'start' | 'join', code?: string) => {
      const nextCode = nextMode === 'join' ? (code ?? groupBuyCode) : '';
      if (nextMode !== groupBuyMode || nextCode !== groupBuyCode) {
        setAppliedCoupon(null);
        setCouponError('');
      }
      setGroupBuyMode(nextMode);
      if (nextMode === 'join' && code) setGroupBuyCode(code);
      else if (nextMode !== 'join') setGroupBuyCode('');
      if (nextMode !== 'regular') {
        setQuantity(1);
        setSelectedCardId(null);
        setCardSelectFee(0);
      }
    },
    selectedCardId,
    cardSelectFee: effectiveSelectFee,
    selectCard: (cardId: number | null, fee: number) => {
      setSelectedCardId(cardId);
      setCardSelectFee(cardId ? Math.max(0, fee) : 0);
      if (cardId !== null) setQuantity(1);
    },
    quantity,
    setQuantity,
    contactEmail,
    setContactEmail: handleSetContactEmail,
    queryPassword,
    setQueryPassword,
    paymentMethod,
    setPaymentMethod: handleSetPaymentMethod,
    usePromoBalance,
    setUsePromoBalance,
    customInputs,
    setCustomInputs,
    submitting,
    submitError,
    turnstileReset,
    setTurnstileToken,
    couponInput,
    setCouponInput,
    appliedCoupon,
    couponError,
    setCouponError,
    validatingCoupon,
    restockEmail,
    setRestockEmail,
    restockDoneMsg,
    restockLoading,
    activeSpec,
    activeSpecStock,
    minBuyQty,
    maxBuyQty,
    userIsAgent,
    agentTier,
    retailUnitPrice,
    tierRules,
    bulkDisplayTiers,
    unitEval,
    unitPrice,
    promoUsedPreview,
    totalAmount,
    paymentFeeRatePct,
    paymentFeeAmount,
    payableWithFee,
    totalSaved,
    balanceInsufficient,
    availablePayments,
    handleApplyCoupon,
    handleRestockSubscribe,
    handleCheckout,
    handleRecoverCheckout,
    startNewCheckout: () => !checkoutBusy.current && clearCheckout(),
    canRecover,
  };
}

type CheckoutProof = { idempotency_key: string; checkout_secret: string };

type CheckoutParamsSnapshot = {
  scope: string;
  specId: string;
  quantity: number;
  paymentMethod: string;
  groupBuyMode: 'regular' | 'start' | 'join';
  groupBuyCode: string;
  selectedCardId: number | null;
  appliedCouponCode: string;
  contactEmail: string;
  queryPassword: string;
  usePromoBalance: boolean;
  customInputsJson: string;
};

function resolveSpecStock(product: Product, spec: Product['specs'][number] | null): number {
  if (product.stock_mode === 'cards' && product.delivery_type !== 'api_key') {
    if (spec && product.spec_stock) {
      const exact = product.spec_stock[spec.id];
      if (typeof exact === 'number') return exact;
      if (product.specs.length <= 1 && typeof product.spec_stock.default === 'number') {
        return product.spec_stock.default;
      }
      return 0;
    }
  }
  return product.available_stock;
}

function readCheckoutProof(key: string): CheckoutProof | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(key) || 'null') as Partial<CheckoutProof> | null;
    if (!p?.idempotency_key || !/^[a-f0-9]{64}$/.test(p.checkout_secret ?? '')) return null;
    return { idempotency_key: p.idempotency_key, checkout_secret: p.checkout_secret as string };
  } catch {
    return null;
  }
}

function saveCheckoutProof(key: string, proof: CheckoutProof | null) {
  try {
    if (proof) sessionStorage.setItem(key, JSON.stringify(proof));
    else sessionStorage.removeItem(key);
  } catch {
    /* 忽略无痕模式或存储受限错误 */
  }
}
