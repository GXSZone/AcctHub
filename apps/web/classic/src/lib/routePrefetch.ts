/**
 * 只在聚焦、悬停等明确意图后预取，避免首屏下载整套收银组件。
 */

import { getStoredLocale, loadLocaleMessages } from '../i18n';
import { preloadCommerceI18n } from '../i18n/namespaces/commerce';

const prefetchedKeys = new Set<string>();

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function canPrefetchOnCurrentNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (conn?.saveData) return false;
  if (conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g' || conn?.effectiveType === '3g')
    return false;
  return true;
}

function prefetchOnce(key: string, loader: () => Promise<unknown>): void {
  if (prefetchedKeys.has(key) || !canPrefetchOnCurrentNetwork()) return;
  prefetchedKeys.add(key);
  void loader().catch(() => {
    prefetchedKeys.delete(key);
  });
}

function warmupCheckoutLocaleShard(): void {
  if (!canPrefetchOnCurrentNetwork()) return;
  const activeLocale = getStoredLocale();
  if (activeLocale === 'zh-CN') return;
  void loadLocaleMessages(activeLocale).catch(() => undefined);
  void preloadCommerceI18n(activeLocale).catch(() => undefined);
  void import('../i18n/namespaces/risk-control')
    .then((m) => m.preloadRiskControlI18n(activeLocale))
    .catch(() => undefined);
}

function warmupAccountLocaleShard(): void {
  if (!canPrefetchOnCurrentNetwork()) return;
  const activeLocale = getStoredLocale();
  if (activeLocale === 'zh-CN') return;
  void import('../i18n/namespaces/account')
    .then((m) => m.preloadAccountI18n(activeLocale))
    .catch(() => undefined);
}

export function prefetchProductCheckoutChunk(): void {
  prefetchOnce('chunk:product-checkout', () => import('../features/storefront/ProductCheckoutForm'));
  warmupCheckoutLocaleShard();
}

export function prefetchProductDetailRoute(): void {
  prefetchOnce('route:product-detail', () => import('../features/storefront/ProductDetailPage'));
  warmupCheckoutLocaleShard();
  if (typeof window !== 'undefined' && window.matchMedia?.('(min-width: 64rem)').matches) {
    prefetchProductCheckoutChunk();
  }
}

export function prefetchOrdersRoute(): void {
  prefetchOnce('route:orders', () => import('../pages/OrdersPage'));
  warmupAccountLocaleShard();
}

export function prefetchHelpRoute(): void {
  prefetchOnce('route:help', () => import('../pages/HelpCenterPage'));
}

export function prefetchTwoFactorRoute(): void {
  prefetchOnce('route:2fa', () => import('../features/totp/TwoFactorPage'));
  if (!canPrefetchOnCurrentNetwork()) return;
  const activeLocale = getStoredLocale();
  if (activeLocale !== 'zh-CN') {
    void import('../i18n/namespaces/totp')
      .then((m) => m.preloadTotpI18n(activeLocale))
      .catch(() => undefined);
  }
}

export function prefetchAccountRoute(): void {
  prefetchOnce('route:account', () => import('../features/account/AccountCenterPage'));
  warmupAccountLocaleShard();
}

export function prefetchDocsRoute(): void {
  prefetchOnce('route:docs', () => import('../features/docs/ApiDocsPage'));
  if (!canPrefetchOnCurrentNetwork()) return;
  const activeLocale = getStoredLocale();
  if (activeLocale !== 'zh-CN') {
    void import('../i18n/namespaces/docs')
      .then((m) => m.preloadDocsI18n(activeLocale))
      .catch(() => undefined);
  }
}

export function prefetchAuthModalChunk(): void {
  prefetchOnce('modal:auth', () => import('../components/AuthModal'));
  warmupCheckoutLocaleShard();
}

export function prefetchSmartSearchChunk(): void {
  prefetchOnce('modal:search', () => import('../components/SmartSearchModal'));
}

export function prefetchRouteByPath(path: string): void {
  if (path.startsWith('/item/')) prefetchProductDetailRoute();
  else if (path.startsWith('/orders')) prefetchOrdersRoute();
  else if (path.startsWith('/help')) prefetchHelpRoute();
  else if (path.startsWith('/2fa')) prefetchTwoFactorRoute();
  else if (path.startsWith('/account')) prefetchAccountRoute();
  else if (path.startsWith('/docs')) prefetchDocsRoute();
}
