import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'theme-first-paint',
      apply: 'build',
      transformIndexHtml(html, { bundle }) {
        // 只提前取当前地址的入口，静态依赖由浏览器的 modulepreload 和 Vite 处理。
        const routes = {
          item: 'ProductDetailPage',
          cart: 'CartPage',
          orders: 'OrdersPage',
          '2fa': 'TwoFactorPage',
          account: 'AccountCenterPage',
          agent: 'AgentPortalPage',
          admin: 'AdminPage',
          help: 'HelpCenterPage',
          legal: 'LegalPage',
          docs: 'ApiDocsPage',
          setup: 'SetupPage',
          sso: 'SsoCallbackPage',
          oauth: 'OAuthCallbackPage',
        };
        const files = Object.values(bundle ?? {});
        const hints = Object.entries(routes).map(([key, name]) => {
          const chunk = files.find(
            (f) => f.type === 'chunk' && f.moduleIds.some((id) => id.endsWith(`/${name}.tsx`))
          );
          if (chunk?.type !== 'chunk') throw new Error(`缺少路由入口 ${name}`);
          return `<meta name="acct-route-${key}" content="/${chunk.fileName}">`;
        });
        const fonts = files.filter((f) =>
          /^assets\/(?:(?:inter|jetbrainsmono|newsreader)-latin|noto(?:sans|serif)sc-home)-[\w-]+\.woff2$/.test(
            f.fileName
          )
        );
        if (fonts.length !== 5) throw new Error('首屏字体分段不完整');
        for (const font of fonts) hints.push(`<meta name="acct-font" content="/${font.fileName}">`);
        // 在首帧前恢复设置，无需等待另一次回源。只内联仓库中固定的初始化脚本。
        const source = readFileSync(new URL('./classic/public/theme-preload.js', import.meta.url), 'utf8')
          .replaceAll('\r\n', '\n')
          .trim();
        return html
          .replace(
            '<script type="module" crossorigin',
            '<script type="module" fetchpriority="high" crossorigin'
          )
          .replace(
            '<link rel="modulepreload" crossorigin href="/assets/react-runtime-',
            '<link rel="modulepreload" fetchpriority="high" crossorigin href="/assets/react-runtime-'
          )
          .replace(
            '<script src="/theme-preload.js"></script>',
            () => `${hints.join('\n  ')}\n  <script>${source}</script>`
          );
      },
    },
    tailwindcss(),
    {
      name: 'script-size-budget',
      apply: 'build',
      generateBundle(_, bundle) {
        const initial = new Set<string>();
        function collect(name: string) {
          const file = bundle[name];
          if (initial.has(name) || file?.type !== 'chunk') return;
          initial.add(name);
          for (const dependency of file.imports) collect(dependency);
        }
        for (const file of Object.values(bundle)) {
          if (file.type === 'chunk' && file.isEntry) collect(file.fileName);
          if (file.type !== 'chunk') continue;
          const size = Buffer.byteLength(file.code);
          if (size > 450000)
            this.error(`脚本 ${file.fileName} 为 ${size} 字节，超过 450 kB，请检查新增的同步依赖`);
        }
        let bytes = 0;
        for (const name of initial) {
          const file = bundle[name];
          if (file?.type === 'chunk') bytes += gzipSync(file.code).length;
        }
        console.log('首屏同步脚本 gzip 字节', bytes);
        if (bytes > 236000) this.error('首屏脚本超过 236 kB，请检查新增的同步依赖');
      },
    },
  ],
  build: {
    rollupOptions: {
      output: {
        // 稳定的框架和校验依赖独立缓存。业务路由仍由动态导入决定加载时机。
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (id.includes('/lucide-react/dist/esm/')) {
            // 编辑、凭据和管理操作图标随业务页加载。
            if (
              /\/(?:arrow-left|arrow-right|arrow-up|ban|banknote|book-open|circle-x|clock|code-xml|copy|credit-card|download|eye|eye-off|file-pen|file-text|flame|gift|globe|headphones|list-filter|lock|log-out|minus|package-check|pencil|pin|plug-zap|plus|rotate-ccw|save|send|shield|shield-off|sliders-vertical|tag|terminal|ticket|trash-2|trending-up|upload|wallet|wand-sparkles)\.js$/.test(
                id
              )
            )
              return 'panel-icons';
            return 'icons';
          }
          if (id.includes('commonjsHelpers.js')) return 'react-runtime';
          if (/\/node_modules\/(?:react|react-dom|scheduler|react-router|react-router-dom)\//.test(id))
            return 'react-runtime';
          if (id.includes('/node_modules/zod/')) return 'validation';
        },
      },
    },
  },
});
