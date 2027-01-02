import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import ts from 'typescript';
import { createApp } from '../apps/api/app.ts';

const base = 'v0.1.0-beta.2';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const hasBaseline = execFileSync('git', ['tag', '--list', base], { encoding: 'utf8' }).trim() === base;
if (
  hasBaseline ||
  process.argv.includes('--baseline') ||
  process.env.GITHUB_REPOSITORY === 'GXSZone/AcctHub'
) {
  const previous = git('ls-tree', '-r', '--name-only', base, 'src', 'shared', 'public', 'index.html')
    .trim()
    .split('\n')
    .filter(
      (p) =>
        !p.includes('.test.') &&
        ![
          'shared/build-flags.d.ts',
          // 真实口令商品在独立的定价面板解锁，旧详情页字段没有后端契约。
          'src/features/commerce/ProductAccessGate.tsx',
          'src/components/AuthDemoShortcuts.tsx',
          'src/components/DemoCashierModal.tsx',
        ].includes(p)
    );
  const current = (path) => readFileSync(join('apps/web/classic', path), 'utf8');
  assert.match(readFileSync('apps/web/Pricing.tsx', 'utf8'), /['"]\/pricing\/unlock['"]/);
  assert.doesNotMatch(current('src/api/storefront.api.ts'), /access_code/);
  for (const p of previous) assert.ok(current(p).length, p);
  for (const [p, re] of [
    ['src/App.tsx', /path="([^"]+)"/g],
    ['src/features/admin/admin-nav.ts', /id: '([^']+)'/g],
    ['src/features/agent/agent-nav.ts', /id: '([^']+)'/g],
  ]) {
    const list = (text) => Array.from(text.matchAll(re), (m) => m[1]);
    const keys = list(git('show', `${base}:${p}`));
    const actual = list(current(p));
    for (const key of keys) assert.ok(actual.includes(key), `${p} 缺少 ${key}`);
    console.log(p, keys.length);
  }
  // 同一变量在浅色、深色和兼容样式中可以多次声明，逐次核对，不能只比较最后一个值。
  const tokens = (css) =>
    Array.from(css.replaceAll(/\/\*[\s\S]*?\*\//g, '').matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gm), (m) => [
      m[1],
      m[2].replaceAll(/\s+/g, ' ').trim(),
    ]);
  const palette = tokens(git('show', `${base}:src/index.css`));
  const names = new Set(palette.map(([key]) => key));
  assert.ok(names.size > 0);
  assert.deepEqual(
    tokens(current('src/index.css')).filter(([key]) => names.has(key)),
    palette,
    'Beta 2 设计令牌有变更'
  );
  console.log('原版文件路径', previous.length, '设计令牌', names.size, '声明', palette.length);
}
// 使用实际注册到 Hono 的路由，覆盖循环注册、路径常量和动态参数。无需数据库连接。
const app = createApp(drizzle.mock(), {
  gateways: { alipay: [], epay: [], stripe: [] },
  registrations: [],
  channels: [],
});
const routes = app.routes
  .filter((r) => r.method !== 'ALL')
  .map((r) => ({ method: r.method, parts: r.path.split('/') }));
const calls = [],
  unresolved = [];
function paths(node, variables, depth = 0) {
  if (!node || depth > 5) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isAsExpression(node)) return paths(node.expression, variables, depth + 1);
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const target = variables.get(node.expression.text);
    if (target && ts.isArrowFunction(target)) return paths(target.body, variables, depth + 1);
  }
  if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const target = variables.get(node.expression.text);
    const map = target && ts.isAsExpression(target) ? target.expression : target;
    if (map && ts.isObjectLiteralExpression(map))
      return map.properties.flatMap((p) =>
        ts.isPropertyAssignment(p) ? paths(p.initializer, variables, depth + 1) : []
      );
  }
  if (ts.isConditionalExpression(node))
    return [...paths(node.whenTrue, variables, depth + 1), ...paths(node.whenFalse, variables, depth + 1)];
  if (ts.isIdentifier(node) && variables.has(node.text))
    return paths(variables.get(node.text), variables, depth + 1);
  if (!ts.isTemplateExpression(node)) return [];
  let values = [node.head.text];
  for (const { expression, literal } of node.templateSpans) {
    const items = paths(expression, variables, depth + 1);
    values = values.flatMap((prefix) =>
      prefix.includes('?')
        ? [prefix]
        : (items.length ? items : [':value']).map((x) => prefix + x + literal.text)
    );
  }
  return [...new Set(values)];
}
function method(init, variables) {
  if (!init) return 'GET';
  if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'post')
    return 'POST';
  if (!ts.isObjectLiteralExpression(init)) return null;
  const m = init.properties.find((prop) => ts.isPropertyAssignment(prop) && prop.name.getText() === 'method');
  if (!m) {
    const spread = init.properties.find(ts.isSpreadAssignment);
    return spread ? method(spread.expression, variables) : 'GET';
  }
  const values = paths(m.initializer, variables);
  return values.length === 1 ? values[0].toUpperCase() : null;
}
function inspect(path) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const variables = new Map();
  let connector = path.endsWith('connectors.ts') ? 'call' : null;
  for (const decl of source.statements) {
    if (!ts.isImportDeclaration(decl) || decl.moduleSpecifier.text !== './connectors') continue;
    const names = decl.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) continue;
    const binding = names.elements.find((e) => (e.propertyName ?? e.name).text === 'call');
    if (binding) connector = binding.name.text;
  }
  const support = path.endsWith('support.api.ts');
  const prefix = support ? source.text.match(/const path = '([^']+)'/)?.[1] : undefined;
  function walk(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const key = node.name.text;
      variables.set(key, variables.has(key) ? undefined : node.initializer);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const pos = `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
      // 两个封装的调用方负责选择方法和路径，统计具体调用，不能把整个封装误算成一个 GET。
      if (name === connector || (support && name === 'request')) {
        const base = support ? prefix : '/manage/connectors/';
        const method = node.arguments[2] && node.arguments[2].getText() !== 'undefined' ? 'POST' : 'GET';
        const urls = paths(node.arguments[1], variables);
        if (!base || !urls.length) unresolved.push(pos);
        else for (const u of urls) calls.push([pos, method, `/api${base}${u.split('?')[0]}`]);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ['api', 'apiRequest', 'apiDownloadBlob'].includes(node.expression.text)
    ) {
      const classic = node.expression.text !== 'api';
      const index = classic ? 0 : 2;
      const url = paths(node.arguments[index], variables).map((value) => value.split('?')[0]);
      const verb = method(node.arguments[index + 1], variables);
      const pos = `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
      const proxy =
        !verb &&
        node.arguments[index + 1] &&
        ts.isConditionalExpression(node.arguments[index + 1]) &&
        (support || path.endsWith('connectors.ts'));
      if (proxy) {
        assert.ok(url[0]?.startsWith(support ? prefix : '/manage/connectors/'), pos);
      } else if (!verb || !url.length || url.some((x) => !x.startsWith('/'))) unresolved.push(pos);
      else
        for (const name of new Set(url)) {
          calls.push([pos, verb, (classic ? '' : '/api') + name]);
        }
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
}
for (const dir of ['apps/web', 'apps/web/classic/src']) {
  for (const p of readdirSync(dir, { recursive: dir.endsWith('src') })) {
    if (/\.tsx?$/.test(p) && !p.includes('.test.') && !p.endsWith('.d.ts')) inspect(join(dir, p));
  }
}
function has(method, path) {
  const parts = path.split('/');
  return routes.some(
    (r) =>
      r.method === method &&
      r.parts.length === parts.length &&
      r.parts.every((s, i) => s.startsWith(':') || parts[i] === s || parts[i] === ':value')
  );
}
const missing = calls.filter(([, verb, url]) => !has(verb, url));
console.log(
  '前端调用点',
  new Set(calls.map((r) => r[0])).size,
  '方法路径组合',
  calls.length,
  '未匹配',
  missing.length,
  '静态无法解析',
  unresolved.length
);
for (const row of missing) console.error(...row);
if (process.argv.includes('--list')) for (const row of unresolved) console.log('需动态验证', row);
assert.ok(calls.length > 0, '没有扫描到正式前端请求');
assert.equal(unresolved.length, 0, '请补齐未能静态确定的路由');
assert.equal(missing.length, 0, '前端调用没有匹配的后端路由');
