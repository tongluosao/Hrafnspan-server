import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareDatabase } from './prepare-database.mjs';

// Ordinary local/GitHub builds remain offline. Workers Builds prepares D1 before
// its default `npx wrangler deploy` command reads the configuration.
const built = spawnSync(process.execPath, [fileURLToPath(new URL('./build-console.mjs', import.meta.url))], {
  stdio: 'inherit',
});
if (built.status !== 0) process.exit(built.status ?? 1);
if (process.env.WORKERS_CI === '1') {
  try {
    prepareDatabase();
  } catch (error) {
    console.error('[D1] 自动初始化失败：' + error.message);
    console.error('请确认构建凭证具有目标账号的 D1 编辑权限（CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID）。');
    process.exit(1);
  }
}
