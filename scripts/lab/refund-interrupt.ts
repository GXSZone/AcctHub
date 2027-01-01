import { writeSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { channelReturn, reserveChannelReturn, type Source } from '../../packages/returns/channels.ts';

// 只有集成测试启动此进程。强制退出而不执行清理，验证下一实例仅依赖已提交的事实。
const url = new URL(process.env.ACCT_TEST_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.username !== 'accthub_runtime' || url.pathname !== '/postgres')
  throw new Error('仅限本地临时库');
const [phase, tenant, buyer, id, merchant, platform, payee] = process.argv.slice(2);
const db = tenantDatabase(drizzle(postgres(url.href, { max: 1 })));
const manager = { tenant, buyer };
const source: Source = {
  tenant,
  merchant,
  platform,
  payee,
  provider: 'epay',
  send: async (row) => {
    if (phase === 'before-send') process.exit(73);
    if (phase === 'accepted') {
      // 测试接收方记录原编号，退出后不会收到客户端完成回写的通知。
      writeSync(1, row.request_no);
      process.exit(73);
    }
    throw new Error('不应再次发单');
  },
  query: async (row) => {
    if (phase === 'before-write') {
      writeSync(1, row.request_no);
      process.exit(73);
    }
    return null;
  },
};
await withTenant(tenant, async () => {
  if (phase === 'frozen') {
    await reserveChannelReturn(db, source, manager, id, '中断恢复');
    process.exit(73);
  }
  await channelReturn(db, [source], manager, id, phase === 'before-write' ? undefined : '中断恢复');
});
throw new Error('未命中退款断点');
