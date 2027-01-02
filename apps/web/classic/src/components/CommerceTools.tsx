import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, Suspense, useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { journey } from '../../../JourneyText';
import { getAuthToken } from '../api/http';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { useI18n } from '../i18n';
import { lazyPanel } from '../lib/routePrefetch';
import { dictionary } from './commerce-copy';
import './commerce-tools.css';

const Operations = lazyPanel(() => import('../../../Operations').then((m) => ({ default: m.Operations })));
const FulfillmentSettings = lazyPanel(() =>
  import('../../../Fulfillment').then((m) => ({ default: m.FulfillmentSettings }))
);
const Sites = lazyPanel(() => import('../../../Sites').then((m) => ({ default: m.Sites })));
const Reports = lazyPanel(() => import('../../../Reports').then((m) => ({ default: m.Reports })));
const Statements = lazyPanel(() => import('../../../Statements').then((m) => ({ default: m.Statements })));
const Returns = lazyPanel(() => import('../../../Returns').then((m) => ({ default: m.Returns })));
const RefundQueue = lazyPanel(() => import('../../../RefundQueue').then((m) => ({ default: m.RefundQueue })));
const Hooks = lazyPanel(() => import('../../../Hooks').then((m) => ({ default: m.Hooks })));
const Trading = lazyPanel(() => import('../../../Trading').then((m) => ({ default: m.Trading })));
const Upstream = lazyPanel(() => import('../../../Upstream').then((m) => ({ default: m.Upstream })));
const Assets = lazyPanel(() => import('../../../Assets'));
const Notifications = lazyPanel(() => import('../../../Notifications'));
const Staff = lazyPanel(() => import('../../../Staff'));
const Desk = lazyPanel(() => import('../../../Desk'));
const Supply = lazyPanel(() => import('../../../Supply'));
const SeatSettings = lazyPanel(() => import('../../../Seats').then((m) => ({ default: m.SeatSettings })));
const Seats = lazyPanel(() => import('../../../Seats').then((m) => ({ default: m.Seats })));
const Pricing = lazyPanel(() => import('../../../Pricing').then((m) => ({ default: m.Pricing })));
const Group = lazyPanel(() => import('../../../Group').then((m) => ({ default: m.Group })));
const Relations = lazyPanel(() => import('../../../finance').then((m) => ({ default: m.Relations })));
const Wallet = lazyPanel(() => import('../../../finance').then((m) => ({ default: m.Wallet })));
const Tiers = lazyPanel(() => import('../../../Tiers').then((m) => ({ default: m.Tiers })));
const Reversal = lazyPanel(() => import('../../../Reversal').then((m) => ({ default: m.Reversal })));
const Referral = lazyPanel(() => import('../../../Referral').then((m) => ({ default: m.Referral })));
const Rotation = lazyPanel(() => import('../../../Rotation').then((m) => ({ default: m.Rotation })));
const Developer = lazyPanel(() => import('../../../Developer'));
const groups = {
  account: ['assets', 'inbox', 'refunds', 'promotions', 'team'],
  agentApi: ['developer'],
  billing: ['walletLines'],
  agents: ['relations', 'levels'],
  marketing: ['promotions', 'rewards'],
  overview: ['desk'],
  orders: ['operations', 'fulfillment'],
  products: ['supply', 'rules', 'sites'],
  finance: ['reports', 'statements', 'returns', 'refunds', 'reversal'],
  settings: ['hooks', 'trading', 'team', 'rotation'],
  upstreams: ['upstream'],
} as const;
type Tool = (typeof groups)[keyof typeof groups][number];
const toolCode = {
  assets: [Assets, Seats],
  inbox: [Notifications],
  refunds: [RefundQueue],
  promotions: [Pricing, Group],
  team: [Staff],
  developer: [Developer],
  walletLines: [Wallet],
  relations: [Relations],
  levels: [Tiers],
  rewards: [Referral],
  desk: [Desk],
  operations: [Operations],
  fulfillment: [FulfillmentSettings],
  supply: [Supply],
  rules: [Assets, SeatSettings],
  sites: [Sites],
  reports: [Reports],
  statements: [Statements],
  returns: [Returns],
  reversal: [Reversal],
  hooks: [Hooks],
  trading: [Trading],
  rotation: [Rotation],
  upstream: [Upstream],
} satisfies Record<Tool, { warm(): void }[]>;

function prepareTool(name: Tool) {
  for (const panel of toolCode[name]) panel.warm();
}

export function CommerceTools({
  area,
  children,
  primaryLabel,
  enabled = true,
  buyer,
  support,
  finance,
}: {
  area: string;
  children: ReactNode;
  primaryLabel: string;
  enabled?: boolean;
  buyer?: string;
  support: (id: string) => void;
  finance?: () => void;
}) {
  const { locale: lang } = useI18n();
  const id = useId();
  const go = useNavigate();
  const [selected, set] = useState<Tool>();
  const [client] = useState(
    () =>
      new QueryClient({
        mutationCache: new MutationCache({
          onSuccess: (_result, _args, _context, mutation) =>
            mutation.meta?.affectsSale
              ? invalidateOuterStorefrontQueries({ me: true, catalog: true })
              : undefined,
        }),
        defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false } },
      })
  );
  const session = getAuthToken();
  if (!enabled || !session || !Object.hasOwn(groups, area)) return children;
  const common = { session, lang, t: dictionary[lang] };
  const w = journey(lang);
  const panels = {
    promotions: (
      <>
        <Pricing {...common} admin={area === 'marketing'} />
        <Group {...common} buyer={buyer} admin={area === 'marketing'} />
      </>
    ),
    levels: <Tiers {...common} />,
    relations: <Relations {...common} />,
    rotation: <Rotation {...common} />,
    walletLines: <Wallet {...common} />,
    reversal: <Reversal {...common} />,
    rewards: <Referral {...common} />,
    developer: <Developer {...common} />,
    team: <Staff {...common} admin={area === 'settings'} showDesk={area === 'account'} />,
    assets: (
      <>
        <Assets
          expanded
          {...common}
          admin={false}
          due={0}
          onBuy={(item) => go(`/item/${item.sku}`)}
          onSupport={support}
        />
        <Seats {...common} />
      </>
    ),
    rules: (
      <>
        <Assets
          expanded
          {...common}
          admin
          due={0}
          onBuy={(item) => go(`/item/${item.sku}`)}
          onSupport={support}
        />
        <SeatSettings {...common} />
      </>
    ),
    inbox: <Notifications expanded {...common} admin={false} />,
    desk: finance && <Desk {...common} onSupport={support} onFinance={finance} />,
    supply: <Supply {...common} />,
    operations: <Operations {...common} />,
    fulfillment: <FulfillmentSettings {...common} />,
    sites: <Sites {...common} />,
    reports: <Reports {...common} expanded />,
    statements: <Statements {...common} />,
    returns: <Returns {...common} />,
    refunds: <RefundQueue showEmpty {...common} />,
    hooks: <Hooks {...common} />,
    trading: <Trading {...common} />,
    upstream: <Upstream {...common} />,
  };
  const style =
    'border border-[var(--border-color)] bg-[var(--bg-surface)] rounded-full px-3.5 py-2 text-xs font-medium cursor-pointer hover:text-[var(--accent)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)] aria-pressed:border-transparent';
  return (
    <div className="min-w-0 space-y-4">
      <fieldset className="min-w-0 flex flex-wrap gap-2" aria-label={primaryLabel}>
        <button
          type="button"
          className={style}
          aria-pressed={!selected}
          aria-controls={id}
          onClick={() => set(undefined)}
        >
          {primaryLabel}
        </button>
        {groups[area as keyof typeof groups].map((name) => (
          <button
            type="button"
            key={name}
            data-tool={name}
            onFocus={() => prepareTool(name)}
            onPointerEnter={() => prepareTool(name)}
            aria-pressed={selected === name}
            aria-controls={id}
            className={style}
            onClick={() => set(selected === name ? undefined : name)}
          >
            {w(name)}
          </button>
        ))}
      </fieldset>
      <div id={id}>
        <div data-primary-panel={area} className="min-w-0 space-y-5" hidden={!!selected}>
          {children}
        </div>
        {selected && (
          <div
            key={selected}
            className="acct-commerce paper-card rounded-2xl p-4 sm:p-6"
            data-panel={selected}
          >
            <QueryClientProvider client={client}>
              <Suspense fallback={<p role="status">{common.t.busy}</p>}>{panels[selected]}</Suspense>
            </QueryClientProvider>
          </div>
        )}
      </div>
    </div>
  );
}
