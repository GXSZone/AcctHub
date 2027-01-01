import { readFileSync } from 'node:fs';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import type { Actor } from '../../packages/store/index.ts';

const immutable = /^\/assets\/[\w.-]+-[\w-]{8,}\.(?:js|css|woff2)$/;

// 正式入口与隔离浏览器共用静态响应策略。只有存在且带内容摘要的构建文件长期复用。
export function installWeb(app: Hono<{ Variables: { actor: Actor } }>) {
  const root = './apps/web/dist';
  const document = readFileSync(`${root}/index.html`, 'utf8');
  app.use(
    '/*',
    serveStatic({
      root,
      onFound(_path, c) {
        c.header('X-Content-Type-Options', 'nosniff');
        c.header(
          'Cache-Control',
          immutable.test(c.req.path) ? 'public, max-age=31536000, immutable' : 'no-store'
        );
      },
    })
  );
  app.get('*', (c) => {
    c.header('Cache-Control', 'no-store');
    if (
      c.req.path === '/api' ||
      c.req.path.startsWith('/api/') ||
      c.req.path.startsWith('/assets/') ||
      !c.req.header('accept')?.includes('text/html')
    )
      return c.notFound();
    return c.html(document);
  });
}
