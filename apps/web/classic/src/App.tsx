import { RefreshCw, ShieldAlert } from 'lucide-react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { BrowserRouter, Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { resolveLocalizedField } from '../shared/domain/i18n';
import {
  AccountCenterPage,
  AdminPage,
  AgentPortalPage,
  AgentSessionBridge,
  AnnouncementDrawer,
  ApiDocsPage,
  AuthModal,
  CartPage,
  ConfirmDialogHost,
  FormValidationHost,
  HelpCenterPage,
  LegalPage,
  NotFoundView,
  OAuthCallbackPage,
  OrdersPage,
  ProductDetailPage,
  RouteLoadingFallback,
  SetupPage,
  SmartSearchModal,
  SsoCallbackPage,
  TwoFactorPage,
  WelcomePopupModal,
} from './AppLazyViews';
import { getAuthRevision, getAuthToken } from './api/http';
import { PrivateSession } from './app/PrivateSession';
import { TenantProvider } from './app/TenantContext';
import { useAppSession } from './app/use-app-session';
import { useStorefrontEffects, type WelcomePopupState } from './app/use-storefront-effects';
import { cancelPendingConfirm, subscribeConfirm } from './components/ConfirmDialog';
import { FloatingSupport } from './components/FloatingSupport';
import { Header } from './components/Header';
import { Recovery, recoveryText } from './components/Recovery';
import { ToastHost } from './components/ToastHost';
import { host } from './host';
import { I18nProvider, useI18n } from './i18n';
import { useCommonModalsI18n } from './i18n/namespaces/common-modals';
import { routeIntent } from './lib/routePrefetch';
import { initThemeSync } from './lib/theme';
import { toast } from './lib/toast';
import { initDeferredValidationSync } from './lib/uiHelpers';
import { CatalogPage } from './pages/CatalogPage';
import { useBootstrapQuery, useNoticesQuery } from './queries/storefront.queries';
import type { Announcement } from './types';

const sessionMessage = {
  'zh-CN': [
    '暂时无法确认登录状态',
    '重新验证',
    '订单和余额暂未加载。重新验证只会查询登录状态，不会重复下单。',
  ],
  'zh-TW': [
    '暫時無法確認登入狀態',
    '重新驗證',
    '訂單和餘額尚未載入。重新驗證只會查詢登入狀態，不會重複下單。',
  ],
  en: [
    'We could not verify your session',
    'Retry',
    'Your orders and balance have not loaded. Retrying checks your session without placing another order.',
  ],
  ja: [
    'ログイン状態を確認できません',
    '再確認',
    '注文と残高を読み込めませんでした。再確認しても注文は重複しません。',
  ],
  ko: [
    '로그인 상태를 확인할 수 없습니다',
    '다시 확인',
    '주문과 잔액을 불러올 수 없습니다. 다시 확인해도 중복 주문되지 않습니다.',
  ],
};
function AppShell() {
  const Banner = host.Banner;
  const { locale, messages: t } = useI18n();
  const m = useCommonModalsI18n();
  const navigate = useNavigate();
  const { pathname, hash } = useLocation();
  const previousPath = useRef(pathname);
  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    // 保留锚点跳转、页内筛选及主动获取焦点的表单。
    if (
      hash ||
      document.querySelector('dialog[open]') ||
      document.activeElement?.matches('input,textarea,select,[contenteditable=true]')
    )
      return;
    document.getElementById('acct-main-content')?.focus({ preventScroll: true });
  }, [pathname, hash]);
  const {
    authScope,
    privateScope,
    privateClient,
    user,
    awaitingIdentity,
    identityError,
    retryIdentity,
    retrying,
    actions,
  } = useAppSession();
  const bootstrapQuery = useBootstrapQuery(pathname !== '/setup' && !awaitingIdentity && !identityError);
  const notices = useNoticesQuery(bootstrapQuery.data?.tenant.slug);
  const bootstrap = useMemo(() => {
    const current = bootstrapQuery.data;
    return current && notices.data
      ? { ...current, announcements: [...notices.data, ...current.announcements] }
      : (current ?? null);
  }, [bootstrapQuery.data, notices.data]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [validationHostTarget, setValidationHostTarget] = useState<EventTarget | null>(null);
  const [validationHostMounted, setValidationHostMounted] = useState(false);
  const [confirmHostMounted, setConfirmHostMounted] = useState(false);
  const [readNoticeIds, setReadNoticeIds] = useState<number[]>(() => {
    try {
      const raw = localStorage.getItem('accthub_read_notice_ids');
      return raw ? (JSON.parse(raw) as number[]) : [];
    } catch {
      return [];
    }
  });

  const markNoticesRead = useCallback((ids: number[]) => {
    if (ids.length === 0) return;
    setReadNoticeIds((prev) => {
      const merged = Array.from(new Set([...prev, ...ids]));
      try {
        localStorage.setItem('accthub_read_notice_ids', JSON.stringify(merged));
      } catch (err) {
        console.warn('Failed to persist read announcement ids:', err);
      }
      return merged;
    });
  }, []);

  const [agentUpstreamNotices, setAgentUpstreamNotices] = useState<Announcement[]>([]);
  const visibleAnnouncements = useMemo(() => {
    const base = bootstrap?.announcements || [];
    if (user?.role !== 'agent' || agentUpstreamNotices.length === 0) return base;
    const seen = new Set(agentUpstreamNotices.map((a) => a.id));
    return [...agentUpstreamNotices, ...base.filter((a) => !seen.has(a.id))];
  }, [agentUpstreamNotices, bootstrap?.announcements, user?.role]);

  const unreadAnnouncementCount = visibleAnnouncements.filter((a) => !readNoticeIds.includes(a.id)).length;
  const [popupState, setPopupState] = useState<WelcomePopupState>({
    open: false,
    title: '',
    content: '',
    badge: '',
    isWelcome: true,
  });

  useStorefrontEffects(bootstrap, setPopupState);

  const openWelcomePopup = useCallback(
    (settingsOverride?: Record<string, string>) => {
      const s = settingsOverride || bootstrap?.settings || {};
      setPopupState({
        open: true,
        title: s.popup_title || m.appDefaultPopupTitle,
        content: s.popup_content || m.appDefaultPopupContent,
        badge: m.ntcPopupBadgeWelcome,
        isWelcome: true,
      });
    },
    [bootstrap?.settings, m.appDefaultPopupContent, m.appDefaultPopupTitle, m.ntcPopupBadgeWelcome]
  );

  const openSingleAnnouncement = useCallback(
    (item: Announcement) => {
      markNoticesRead([item.id]);
      setPopupState({
        open: true,
        title: resolveLocalizedField({
          locale,
          baseZh: item.title,
          legacyEn: item.title_en,
          translationsJson: item.translations_json,
          field: 'title',
        }),
        content: resolveLocalizedField({
          locale,
          baseZh: item.content,
          legacyEn: item.content_en,
          translationsJson: item.translations_json,
          field: 'content',
        }),
        badge:
          item.level === 'highlight'
            ? m.ntcLevelHighlight
            : item.level === 'warning'
              ? m.ntcLevelWarning
              : m.ntcLevelInfo,
        isWelcome: false,
      });
    },
    [locale, markNoticesRead, m.ntcLevelHighlight, m.ntcLevelWarning, m.ntcLevelInfo]
  );

  const openAnnouncementsDrawer = useCallback(() => {
    const allIds = visibleAnnouncements.map((a) => a.id);
    markNoticesRead(allIds);
    setNoticeOpen(true);
  }, [visibleAnnouncements, markNoticesRead]);

  useEffect(() => {
    const cleanupTheme = initThemeSync();
    const cleanupValidation = initDeferredValidationSync();

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (document.querySelector('dialog:modal:not([aria-labelledby="smart-search-title"])')) return;
        setSearchOpen((prev) => !prev);
      }
    };
    const onFirstInvalid = (event: Event) => {
      if (
        !(
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLSelectElement ||
          event.target instanceof HTMLTextAreaElement
        )
      ) {
        return;
      }
      event.preventDefault();
      event.target.classList.add('user-invalid-fallback');
      event.target.setAttribute('aria-invalid', 'true');
      setValidationHostTarget(event.target);
      setValidationHostMounted(true);
      document.removeEventListener('invalid', onFirstInvalid, true);
    };
    const unsubscribeConfirm = subscribeConfirm((req) => {
      if (req) setConfirmHostMounted(true);
    });
    document.addEventListener('invalid', onFirstInvalid, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubscribeConfirm();
      cleanupTheme();
      cleanupValidation();
      document.removeEventListener('invalid', onFirstInvalid, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const isSubDomain = Boolean(bootstrap?.tenant?.isSubAgent);

  const handleLogout = () => {
    const leaving = actions.logout();
    const revision = getAuthRevision();
    const atExit = window.location.href;
    void leaving
      .then((confirmed) => {
        if (getAuthRevision() !== revision || getAuthToken()) return;
        if (!confirmed) toast.error(recoveryText(locale)[5]);
        if (window.location.href !== atExit) return;
        const path = window.location.pathname;
        // 仅在私有工作区（会员中心 / 分站工作台 / 总控后台）退出时回到首页，公共工具页（如 /2fa）留原地清空私有态
        if (path.startsWith('/account') || path.startsWith('/agent') || path.startsWith('/admin')) {
          navigate('/', { replace: true });
        }
      })
      .catch((err: Error) => toast.error(err.message));
  };

  if (identityError)
    return (
      <main className="max-w-lg mx-auto px-4 py-16 sm:py-24">
        <section role="alert" aria-busy={retrying} className="paper-card p-6 sm:p-8 rounded-2xl space-y-4">
          <div className="inline-flex items-center justify-center size-11 rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <ShieldAlert aria-hidden="true" className="size-6" />
          </div>
          <h1 className="font-editorial text-2xl font-semibold">{sessionMessage[locale][0]}</h1>
          <p className="text-sm text-balance leading-relaxed text-[var(--ink-secondary)]">
            {sessionMessage[locale][2]}
          </p>
          <button
            type="button"
            className="inline-flex items-center gap-2 cursor-pointer disabled:opacity-60 px-5 py-3 rounded-xl text-sm font-semibold bg-[var(--accent)] text-[var(--bg-canvas-light)] hover:bg-[var(--accent-hover)]"
            disabled={retrying}
            onClick={() => void retryIdentity()}
          >
            <RefreshCw className={`size-4 ${retrying ? 'animate-spin' : ''}`} aria-hidden="true" />
            {sessionMessage[locale][1]}
          </button>
        </section>
      </main>
    );
  if (awaitingIdentity) return <RouteLoadingFallback />;
  return (
    <TenantProvider bootstrap={bootstrap} isLoading={bootstrapQuery.isLoading} error={bootstrapQuery.error}>
      <div className="min-h-screen flex flex-col">
        <a href="#acct-main-content" className="acct-skip-link">
          {t.skipToMain}
        </a>
        <Header
          bootstrap={bootstrap}
          user={user}
          unreadAnnouncementCount={unreadAnnouncementCount}
          onOpenSearch={() => setSearchOpen(true)}
          onOpenAuth={() => setAuthOpen(true)}
          onOpenAnnouncements={openAnnouncementsDrawer}
          onLogout={handleLogout}
        />

        <div id="acct-main-content" tabIndex={-1} className="flex-1 outline-none">
          <Suspense fallback={<RouteLoadingFallback />}>
            <PrivateSession key={privateScope} scope={privateScope} client={privateClient}>
              {Banner && (
                <Banner
                  lang={locale}
                  session={getAuthToken() ?? ''}
                  exit={() => {
                    actions.clearSession();
                    navigate('/');
                  }}
                />
              )}
              <Recovery key={pathname}>
                <Routes>
                  <Route
                    path="/"
                    element={
                      <CatalogPage
                        bootstrap={bootstrap}
                        user={user}
                        onOpenSearch={() => setSearchOpen(true)}
                        onOpenAnnouncements={openAnnouncementsDrawer}
                        onSelectAnnouncement={openSingleAnnouncement}
                        onOpenWelcomePopup={() => openWelcomePopup()}
                      />
                    }
                  />
                  <Route
                    path="/item/:id"
                    element={
                      <ProductDetailPage
                        bootstrap={bootstrap}
                        user={user}
                        onBalanceChange={actions.updateBalanceCache}
                        onRefreshUser={() => void actions.refreshMe()}
                        onOpenAuth={() => setAuthOpen(true)}
                      />
                    }
                  />
                  <Route
                    path="/cart"
                    element={
                      <CartPage user={user} bootstrap={bootstrap} onPaid={() => void actions.refreshMe()} />
                    }
                  />
                  <Route path="/orders" element={<OrdersPage user={user} bootstrap={bootstrap} />} />
                  <Route path="/2fa" element={<TwoFactorPage user={user} />} />
                  <Route
                    path="/account"
                    element={
                      <AccountCenterPage
                        user={user}
                        bootstrap={bootstrap}
                        onOpenAuth={() => setAuthOpen(true)}
                        onRefreshUser={() => void actions.refreshMe()}
                        onStorefrontUpdated={() => void actions.refreshBootstrap()}
                      />
                    }
                  />
                  <Route
                    path="/account/:section"
                    element={
                      <AccountCenterPage
                        user={user}
                        bootstrap={bootstrap}
                        onOpenAuth={() => setAuthOpen(true)}
                        onRefreshUser={() => void actions.refreshMe()}
                        onStorefrontUpdated={() => void actions.refreshBootstrap()}
                      />
                    }
                  />
                  <Route
                    path="/agent"
                    element={
                      <AgentPortalPage
                        user={user}
                        bootstrap={bootstrap}
                        onOpenAuth={() => setAuthOpen(true)}
                        onRefreshUser={() => void actions.refreshMe()}
                        onStorefrontUpdated={() => void actions.refreshBootstrap()}
                      />
                    }
                  />
                  <Route path="/help" element={<HelpCenterPage />} />
                  <Route path="/legal/:type" element={<LegalPage />} />
                  <Route path="/docs" element={<ApiDocsPage user={user} />} />
                  <Route
                    path="/sso/callback"
                    element={<SsoCallbackPage onSuccess={actions.setUserCache} />}
                  />
                  <Route
                    path="/oauth/callback"
                    element={<OAuthCallbackPage onSuccess={actions.setUserCache} />}
                  />
                  <Route
                    path="/setup"
                    element={
                      <SetupPage
                        onInitialized={async () => {
                          await Promise.all([actions.refreshMe(), actions.refreshBootstrap()]);
                        }}
                      />
                    }
                  />
                  <Route
                    path="/admin"
                    element={
                      isSubDomain || user?.role !== 'admin' ? (
                        <NotFoundView homeTo="/" />
                      ) : (
                        <AdminPage
                          user={user}
                          onOpenAuth={() => setAuthOpen(true)}
                          onStorefrontUpdated={() => void actions.refreshBootstrap()}
                        />
                      )
                    }
                  />
                </Routes>
              </Recovery>
              {user?.role === 'agent' && (
                <Suspense fallback={null}>
                  <AgentSessionBridge
                    user={user}
                    welcomePopupOpen={popupState.open}
                    onSyncUpstreamNotices={setAgentUpstreamNotices}
                  />
                </Suspense>
              )}
            </PrivateSession>
          </Suspense>
        </div>

        <footer
          className="mt-12 border-t py-6 px-4 sm:px-6 text-xs"
          style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
        >
          <div className="max-w-[1440px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
            <div>
              <strong className="font-editorial text-sm" style={{ color: 'var(--ink-primary)' }}>
                {bootstrap?.settings?.brand_name || 'AcctHub'}
              </strong>{' '}
              · {bootstrap?.settings?.brand_tagline || m.appDefaultTagline}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span>{bootstrap?.tenant?.footerText || m.appDefaultFooter}</span>
              <span aria-hidden="true">·</span>
              <Link
                {...routeIntent('/legal/')}
                to="/legal/terms"
                className="hover:underline"
                style={{ color: 'var(--ink-secondary)' }}
              >
                {t.footerTerms}
              </Link>
              <Link
                {...routeIntent('/legal/')}
                to="/legal/privacy"
                className="hover:underline"
                style={{ color: 'var(--ink-secondary)' }}
              >
                {t.footerPrivacy}
              </Link>
              <Link
                {...routeIntent('/legal/')}
                to="/legal/refund"
                className="hover:underline"
                style={{ color: 'var(--ink-secondary)' }}
              >
                {t.footerRefund}
              </Link>
            </div>
          </div>
        </footer>

        {/* 退场动画完成后原生弹窗已归还焦点。同步卸载，避免快速再次激活时两次状态更新被合并。 */}
        {searchOpen && (
          <Recovery dismiss={() => setSearchOpen(false)}>
            <Suspense fallback={null}>
              <SmartSearchModal open={searchOpen} onClose={() => flushSync(() => setSearchOpen(false))} />
            </Suspense>
          </Recovery>
        )}
        {authOpen && (
          <Recovery dismiss={() => setAuthOpen(false)}>
            <Suspense fallback={null}>
              <AuthModal
                key={authScope}
                open={authOpen}
                bootstrap={bootstrap}
                onClose={() => flushSync(() => setAuthOpen(false))}
                onSuccess={(user) => {
                  actions.setUserCache(user);
                  setAuthOpen(false);
                }}
              />
            </Suspense>
          </Recovery>
        )}
        {noticeOpen && (
          <Recovery dismiss={() => setNoticeOpen(false)}>
            <Suspense fallback={null}>
              <AnnouncementDrawer
                open={noticeOpen}
                onClose={() => flushSync(() => setNoticeOpen(false))}
                announcements={visibleAnnouncements}
              />
            </Suspense>
          </Recovery>
        )}
        {popupState.open && (
          <Recovery dismiss={() => setPopupState((prev) => ({ ...prev, open: false }))}>
            <Suspense fallback={null}>
              <WelcomePopupModal
                open={popupState.open}
                title={popupState.title}
                content={popupState.content}
                badge={popupState.badge}
                showDismissToday={popupState.isWelcome}
                onClose={() => flushSync(() => setPopupState((prev) => ({ ...prev, open: false })))}
                onDismissToday={() => {
                  try {
                    const version = bootstrap?.settings?.popup_version || '1';
                    localStorage.setItem(
                      `accthub_popup_dismiss_${version}`,
                      new Date().toISOString().slice(0, 10)
                    );
                  } catch (err) {
                    console.warn('Failed to persist popup dismiss state:', err);
                  }
                }}
              />
            </Suspense>
          </Recovery>
        )}
        <Recovery>
          <Suspense fallback={null}>
            {!/^\/admin(?:\/|$)/i.test(pathname) && (
              <FloatingSupport
                label={bootstrap?.settings?.support_label}
                url={bootstrap?.settings?.support_url}
                note={bootstrap?.settings?.support_note}
                mediaJson={bootstrap?.settings?.support_media_json}
                linksJson={bootstrap?.settings?.support_links_json}
              />
            )}
          </Suspense>
        </Recovery>
        {confirmHostMounted && (
          <Recovery onFailure={cancelPendingConfirm} dismiss={() => setConfirmHostMounted(false)}>
            <Suspense fallback={null}>
              <ConfirmDialogHost />
            </Suspense>
          </Recovery>
        )}
        {validationHostMounted && (
          <Recovery dismiss={() => setValidationHostMounted(false)}>
            <Suspense fallback={null}>
              <FormValidationHost initialInvalidTarget={validationHostTarget} />
            </Suspense>
          </Recovery>
        )}
        <ToastHost />
      </div>
    </TenantProvider>
  );
}

export default function App() {
  return (
    <Recovery>
      <I18nProvider>
        <BrowserRouter>
          <AppShell />
        </BrowserRouter>
      </I18nProvider>
    </Recovery>
  );
}
