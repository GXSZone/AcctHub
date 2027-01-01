// 共用域名的分店跳转只延续店铺短名。域名绑定与最终可访问店铺仍由服务端决定。
export function shopPath(path: string, search = location.search) {
  const shop = new URLSearchParams(search).get('shop');
  if (!shop || shop === 'main' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(shop)) return path;
  const target = new URL(path, 'https://store.invalid');
  if (target.searchParams.has('shop')) return path;
  target.searchParams.set('shop', shop);
  return target.pathname + target.search + target.hash;
}
