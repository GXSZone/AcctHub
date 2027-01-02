import { Check, ShoppingCart } from 'lucide-react';
import { useMemo, useRef, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { useI18n } from '../i18n';
import { cartText } from '../i18n/cart';
import { cartItems, cartKey, readCart, subscribeCart, updateCart } from '../lib/cart';
import { routeIntent } from '../lib/routePrefetch';
import { toast } from '../lib/toast';
import type { BootstrapPayload, Product, UserProfile } from '../types';

export type CartProps = { user: UserProfile | null; bootstrap: BootstrapPayload | null };
export function useCart({ user, bootstrap }: CartProps) {
  const slug = bootstrap?.tenant.slug;
  const key = cartKey(slug, user);
  const raw = useSyncExternalStore(subscribeCart, () => readCart(key));
  const rows = useMemo(() => cartItems(raw), [raw]);
  return { slug, key, rows };
}
export function CartLink({ product, ...props }: CartProps & { product?: Product }) {
  const { locale } = useI18n(),
    t = cartText[locale];
  const { key, rows, slug } = useCart(props);
  const entry = useRef<HTMLAnchorElement>(null);
  if (!key) return null;
  const inCart = product && rows.some((r) => r.sku === product.slug);
  const add = product && product.available_stock > 0 && (!product.require_login || props.user) && !inCart;
  return (
    <div className="flex flex-wrap items-center gap-2" data-cart-entry>
      {product && add && (
        <button
          type="button"
          className="acct-btn-secondary"
          data-cart-add
          onClick={() => {
            if (updateCart(key, product.slug, 'add')) entry.current?.focus({ preventScroll: true });
            else toast.error(t.fail);
          }}
        >
          {t.add}
        </button>
      )}
      {product && (
        <span
          role="status"
          className="empty:hidden inline-flex items-center gap-1 text-xs font-medium text-[var(--success)]"
        >
          {inCart && (
            <>
              <Check className="size-4 shrink-0" aria-hidden="true" />
              {t.added}
            </>
          )}
        </span>
      )}
      <Link
        ref={entry}
        {...routeIntent('/cart')}
        to={`/cart?shop=${slug}`}
        className="inline-flex items-center gap-1.5 py-2 px-3 rounded-full text-xs font-semibold bg-[var(--accent-soft)] text-[var(--accent)] no-underline"
      >
        <ShoppingCart className="size-4" aria-hidden="true" />
        {t.title}
        <span className="font-mono-num">{rows.length}</span>
      </Link>
    </div>
  );
}
