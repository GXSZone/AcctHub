import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { BUSINESS_LIMITS } from '../../../shared/constants/limits';
import type { Product } from '../../types';

const checkoutProof = z.object({
  idempotency_key: z
    .string()
    .startsWith('ord_')
    .refine((value) => z.uuidv4().safeParse(value.slice(4)).success),
});
export type CheckoutProof = z.infer<typeof checkoutProof>;

export function resolveSpecStock(product: Product, spec: Product['specs'][number] | null): number {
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

export function resolveCheckoutQtyBounds(params: {
  product: Product;
  groupBuyMode: 'regular' | 'start' | 'join';
  selectedCardId: number | null;
  activeSpecStock: number;
}): { minBuyQty: number; maxBuyQty: number } {
  const { product, groupBuyMode, selectedCardId, activeSpecStock } = params;
  const singleLocked = groupBuyMode !== 'regular' || selectedCardId !== null;
  const minBuyQty = singleLocked ? 1 : Math.max(1, Number(product.min_quantity || 1));
  const productMaxCap =
    Number(product.max_quantity || 0) > 0
      ? Math.min(BUSINESS_LIMITS.MAX_ORDER_QUANTITY, Number(product.max_quantity))
      : BUSINESS_LIMITS.MAX_ORDER_QUANTITY;
  const maxBuyQty = singleLocked
    ? 1
    : Math.max(minBuyQty, Math.min(productMaxCap, activeSpecStock || productMaxCap));
  return { minBuyQty, maxBuyQty };
}

export function resolveProductSwitchDefaults(
  product: Product,
  initialSpecId?: string,
  initialGroupBuyCode?: string
) {
  const nextSpecId =
    initialSpecId && product.specs.some((s) => s.id === initialSpecId)
      ? initialSpecId
      : product.specs[0]?.id || '';
  const nextGroupBuyMode: 'regular' | 'start' | 'join' =
    product.group_buy?.enabled && product.group_buy.price && initialGroupBuyCode ? 'join' : 'regular';
  const nextGroupBuyCode = initialGroupBuyCode || '';
  const nextSpec = product.specs.find((s) => s.id === nextSpecId) || product.specs[0] || null;
  const nextSpecStock = resolveSpecStock(product, nextSpec);
  const { minBuyQty: nextMinQty, maxBuyQty: nextMaxQty } = resolveCheckoutQtyBounds({
    product,
    groupBuyMode: nextGroupBuyMode,
    selectedCardId: null,
    activeSpecStock: nextSpecStock,
  });
  const nextQuantity = nextSpecStock > 0 && nextMinQty > nextMaxQty ? nextMaxQty : nextMinQty;
  return { nextSpecId, nextGroupBuyMode, nextGroupBuyCode, nextQuantity };
}

export const requestKey = (host: string, cart: string, sku: string) =>
  `accthub.checkout.${host}.${cart}.${sku}`;
export function clearMatchingProof(key: string, requestId: string) {
  if (readCheckoutProof(key)?.idempotency_key === `ord_${requestId}`) saveCheckoutProof(key, null);
}
export function readCheckoutProof(key: string): CheckoutProof | null {
  try {
    const parsed = checkoutProof.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null'));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveCheckoutProof(key: string, proof: CheckoutProof | null) {
  try {
    const result = checkoutProof.safeParse(proof);
    if (result.success) sessionStorage.setItem(key, JSON.stringify(result.data));
    else sessionStorage.removeItem(key);
  } catch {
    /* 忽略无痕模式或存储受限错误 */
  }
}

export function createFreshCheckoutProof(): CheckoutProof {
  return {
    idempotency_key: `ord_${crypto.randomUUID()}`,
  };
}

// 表单编辑不会改变已经发出的请求。只在确认终态、明确拒绝或用户确认另开一单后清理。
export function useCheckoutProofLifecycle(checkoutKey: string, paidResetSignal: number, onPaid: () => void) {
  const [canRecover, setCanRecover] = useState(() => !!readCheckoutProof(checkoutKey));
  const lastPaid = useRef(paidResetSignal);
  useEffect(() => {
    setCanRecover(!!readCheckoutProof(checkoutKey));
  }, [checkoutKey]);
  useEffect(() => {
    if (paidResetSignal > 0 && lastPaid.current !== paidResetSignal) {
      lastPaid.current = paidResetSignal;
      saveCheckoutProof(checkoutKey, null);
      setCanRecover(false);
      onPaid();
    }
  }, [checkoutKey, paidResetSignal, onPaid]);
  return {
    canRecover,
    getProof: () => readCheckoutProof(checkoutKey),
    persistProof(proof: CheckoutProof) {
      saveCheckoutProof(checkoutKey, proof);
      if (readCheckoutProof(checkoutKey)?.idempotency_key !== proof.idempotency_key)
        throw new Error('STORAGE');
      setCanRecover(true);
    },
    resetCheckoutProof() {
      saveCheckoutProof(checkoutKey, null);
      setCanRecover(false);
    },
  };
}
