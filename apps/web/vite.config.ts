import { readFileSync } from 'node:fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'theme-first-paint',
      apply: 'build',
      transformIndexHtml(html) {
        // 在首帧前恢复设置，无需等待另一次回源。只内联仓库中固定的初始化脚本。
        const source = readFileSync(new URL('./classic/public/theme-preload.js', import.meta.url), 'utf8')
          .replaceAll('\r\n', '\n')
          .trim();
        return html.replace('<script src="/theme-preload.js"></script>', () => `<script>${source}</script>`);
      },
    },
    tailwindcss(),
    {
      name: 'script-size-budget',
      apply: 'build',
      generateBundle(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type !== 'chunk') continue;
          const size = Buffer.byteLength(file.code);
          if (size > 450000)
            this.error(`脚本 ${file.fileName} 为 ${size} 字节，超过 450 kB，请检查新增的同步依赖`);
        }
      },
    },
  ],
  build: {
    rollupOptions: {
      output: {
        // 稳定的框架和校验依赖独立缓存。业务路由仍由动态导入决定加载时机。
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (/\/node_modules\/(?:react|react-dom|scheduler|react-router|react-router-dom)\//.test(id))
            return 'react-runtime';
          if (id.includes('/node_modules/zod/')) return 'validation';
        },
      },
    },
  },
});
