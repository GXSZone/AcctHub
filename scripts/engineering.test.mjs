import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateCommitMessage } from './check-commit-msg.mjs';
import { Latency } from './latency.ts';

test('首页不连接外部字体，原版字体族及许可随自部署包交付', () => {
  const root = 'apps/web/classic/';
  const read = (p) => readFileSync(root + p, 'utf8');
  const html = read('index.html');
  assert.doesNotMatch(
    html + read('public/theme-preload.js'),
    /fonts\.(googleapis|gstatic)\.com|google-fonts/
  );
  const css = read('src/fonts/faces.css');
  const license = read('public/fonts-OFL.txt');
  for (const name of ['Inter', 'JetBrains Mono', 'Newsreader', 'Noto Sans SC', 'Noto Serif SC']) {
    assert.ok(css.includes(`font-family: "${name}"`));
    assert.ok(license.includes(name));
  }
  assert.match(license, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.equal(css.match(/@font-face/g)?.length, css.match(/font-display: swap/g)?.length);
  assert.doesNotMatch(css, /https?:|local\(/);
  const files = Array.from(css.matchAll(/url\(["']?\.\/([\w-]+\.woff2)["']?\)/g), (m) => m[1]);
  const primary = files.filter((name) =>
    /^(?:(?:inter|jetbrainsmono|newsreader)-latin|noto(?:sans|serif)sc-home)\.woff2$/.test(name)
  );
  assert.equal(primary.length, 5);
  assert.equal(new Set(files).size, files.length);
  assert.deepEqual(
    [...files].sort(),
    readdirSync(`${root}src/fonts`)
      .filter((name) => name.endsWith('.woff2'))
      .sort()
  );
  let first = 0;
  for (const file of files) {
    const bytes = readFileSync(`${root}src/fonts/${file}`);
    assert.equal(bytes.toString('ascii', 0, 4), 'wOF2');
    assert.equal(bytes.readUInt32BE(8), bytes.length);
    if (primary.includes(file)) first += bytes.length;
  }
  assert.ok(first <= 350 * 1024, `五个首屏字体合计 ${first} 字节，超出 350 KiB 预算`);
});

test('提交标题和正文遵守仓库约定', () => {
  for (const msg of [
    'feat: 新增会员折扣',
    'fix(api)!: 移除旧版接口\n\n改用订单查询。',
    'docs: 更新部署说明\r\n# 注释',
  ])
    assert.equal(validateCommitMessage(msg).valid, true, msg);
  for (const msg of [
    'fix:  修改错误提示',
    'fix: typo',
    'fixup! feat: 新增会员折扣',
    'feat: 新增会员折扣\n正文',
    'fix: 简短',
    '\ufeffMerge branch',
    `docs: ${'文'.repeat(75)}`,
  ])
    assert.equal(validateCommitMessage(msg).valid, false, msg);
});
test('按毫秒统计的分位数与完整排序一致，重置不影响总样本', () => {
  const all = new Latency(),
    minute = new Latency();
  const input = Array.from({ length: 10001 }, (_, i) => (i % 103 === 0 ? 62001.7 : (i % 143) / 3));
  for (const value of input) {
    all.add(value);
    minute.add(value);
  }
  input.sort((a, b) => a - b);
  for (const p of [0, 0.5, 0.95, 0.99, 1])
    assert.equal(all.percentile(p), Math.round(input[Math.floor((input.length - 1) * p)]));
  minute.reset();
  assert.equal(minute.percentile(0.95), 0);
  assert.equal(all.count, input.length);
});
