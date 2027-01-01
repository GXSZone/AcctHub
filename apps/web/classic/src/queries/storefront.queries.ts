/**
 * 前台商城与认证领域 TanStack Query v5 Hooks
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import type {
  StorefrontCheckoutPreviewInput,
  ValidateCouponInput,
} from '../../shared/contracts/storefront.contract';
import { authApi } from '../api/auth.api';
import { getAuthRevision, getAuthScope, getAuthToken, setAuthToken, subscribeAuthChanges } from '../api/http';
import { storefrontApi } from '../api/storefront.api';
import { invalidateProducts, queryClient as sessionClient } from '../app/query-client';
import { host as storefrontHost } from '../host';
import type { UserProfile } from '../types';
import { queryKeys } from './query-keys';

export function useBootstrapQuery(enabled = true) {
  const host = getAuthScope();
  return useQuery({
    queryKey: queryKeys.bootstrap(host),
    queryFn: () => storefrontApi.bootstrap(),
    // 仅匿名入口可用公开初始目录占位，不写入身份或商品查询缓存。
    placeholderData: () =>
      enabled && !getAuthToken() ? storefrontHost.initialDirectory?.()?.bootstrap : undefined,
    enabled,
    gcTime: 0,
    staleTime: 60_000,
    retry: (failureCount, err) => {
      if (err && typeof err === 'object' && 'status' in err && Number(err.status) === 403) return false;
      return failureCount < 1;
    },
  });
}

export function useNoticesQuery(slug?: string | null) {
  return useQuery({
    queryKey: ['storefront', 'notices', getAuthScope(), slug],
    queryFn: ({ signal }) => storefrontApi.announcements(slug ?? '', signal),
    enabled: !!slug,
    retry: 1,
    staleTime: 60000,
    gcTime: 0,
  });
}

export function useProductsQuery(params: { category?: string; q?: string; tag?: string }) {
  return useQuery({
    queryKey: [...queryKeys.products(params), getAuthScope()],
    queryFn: () => storefrontApi.listProducts(params),
    // 初始目录只用于匿名的未筛选列表，立即重新获取库存与购买资格。
    initialData: () => {
      const { category, tag, q } = params;
      if (tag || q || getAuthToken() || (category !== 'featured' && category !== 'all')) return;
      const data = storefrontHost.initialDirectory?.();
      if (!data) return;
      return {
        items: category === 'all' ? data.items : data.items.filter((item) => item.is_featured),
        channels: [],
      };
    },
    initialDataUpdatedAt: 0,
  });
}

export function useProductQuery(idOrSlug: string | undefined, accessCode = '') {
  return useQuery({
    queryKey: [...queryKeys.product(idOrSlug || '', accessCode), getAuthScope()],
    queryFn: () => storefrontApi.getProduct(idOrSlug || '', accessCode),
    enabled: Boolean(idOrSlug),
  });
}

export function useHelpArticlesQuery() {
  return useQuery({
    queryKey: [...queryKeys.helpArticles(), getAuthScope()],
    queryFn: () => storefrontApi.getHelp(),
    staleTime: 60_000,
  });
}

export function useConciergeMatchMutation() {
  return useMutation({
    mutationFn: (prompt: string) => storefrontApi.conciergeMatch(prompt),
  });
}

export function useValidateCouponMutation() {
  return useMutation({
    mutationFn: ({
      code,
      subtotal,
      product_id,
      spec_id,
      quantity,
      selected_card_id,
      use_promo_balance,
      group_buy_mode,
      group_buy_code,
      access_code,
    }: ValidateCouponInput) =>
      storefrontApi.validateCoupon(code, subtotal, {
        product_id,
        spec_id,
        quantity,
        selected_card_id,
        use_promo_balance,
        group_buy_mode,
        group_buy_code,
        access_code,
      }),
  });
}

export function useCheckoutPreviewMutation() {
  return useMutation({
    mutationFn: (payload: StorefrontCheckoutPreviewInput) => storefrontApi.checkoutPreview(payload),
  });
}

export function useRestockSubscribeMutation() {
  return useMutation({
    mutationFn: (payload: { product_id: number; spec_id?: string; email: string }) =>
      storefrontApi.subscribeRestock(payload),
  });
}

export function useAuthScope() {
  useLocation();
  useSyncExternalStore(subscribeAuthChanges, getAuthRevision, getAuthRevision);
  return getAuthScope();
}

export function useMeQuery(scope: string) {
  const qc = useQueryClient();
  useEffect(() => {
    qc.removeQueries({ queryKey: ['auth', 'me'], predicate: (query) => query.queryKey[2] !== scope });
  }, [qc, scope]);
  return useQuery({
    queryKey: queryKeys.me(scope),
    queryFn: async ({ signal }) => {
      if (!getAuthToken()) return null;
      try {
        const res = await authApi.me(signal);
        return res.user;
      } catch (error) {
        if (
          !signal.aborted &&
          scope === getAuthScope() &&
          error instanceof Error &&
          error.message === 'UNAUTHORIZED'
        ) {
          setAuthToken(null);
          return null;
        }
        throw error;
      }
    },
    retry: false,
    networkMode: 'always',
    gcTime: 0,
    staleTime: 30_000,
  });
}

export function useLoginMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (input: { email: string; password: string; turnstile_token?: string; totp_code?: string }) =>
      authApi.login(input.email, input.password, input.turnstile_token, input.totp_code),
  });
}

export function useRegisterMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (input: {
      email: string;
      password: string;
      display_name: string;
      turnstile_token?: string;
      referral_code?: string;
    }) =>
      authApi.register(
        input.email,
        input.password,
        input.display_name,
        input.turnstile_token,
        input.referral_code
      ),
  });
}

export function useForgotPasswordMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (email: string) => authApi.forgotPassword(email),
  });
}

export function useResetPasswordMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (input: { email: string; code: string; new_password: string; totp_code?: string }) =>
      authApi.resetPassword(input.email, input.code, input.new_password, input.totp_code),
  });
}

export function useIssueSsoMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (redirectPath?: string) => authApi.issueSso(redirectPath),
  });
}

export function useAuthActions(scope: string) {
  const qc = sessionClient;

  const setUserCache = (user: UserProfile | null) => {
    if (user && !getAuthToken()) return;
    qc.setQueryData(queryKeys.me(getAuthScope()), user);
  };

  const updateBalanceCache = (balance: number) => {
    if (getAuthScope() !== scope) return;
    qc.setQueryData<UserProfile | null>(queryKeys.me(scope), (prev) => (prev ? { ...prev, balance } : prev));
  };

  const clearSession = () => {
    if (getAuthScope() !== scope) return;
    setAuthToken(null);
    setUserCache(null);
  };

  const logout = async () => {
    if (getAuthScope() !== scope) return;
    const token = getAuthToken();
    // 先阻止页面刷新继续使用旧会话，远端注销完成后不再改动新登录状态。
    clearSession();
    if (token) await authApi.logout(token).catch(() => undefined);
  };

  const refreshMe = () => qc.invalidateQueries({ queryKey: queryKeys.me(getAuthScope()) });
  const refreshBootstrap = async () => {
    const host = getAuthScope();
    try {
      const fresh = await storefrontApi.bootstrap(true);
      if (host !== getAuthScope()) return;
      qc.setQueryData(queryKeys.bootstrap(host), fresh);
      await qc.invalidateQueries({ queryKey: ['storefront', 'notices'] });
    } catch {
      await qc.invalidateQueries({ queryKey: ['storefront', 'bootstrap'] });
    }
    if (host === getAuthScope()) await invalidateProducts();
  };

  return {
    setUserCache,
    updateBalanceCache,
    clearSession,
    logout,
    refreshMe,
    refreshBootstrap,
  };
}
