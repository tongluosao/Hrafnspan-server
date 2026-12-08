import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// vitest 4：pool 改用 cloudflareTest 插件（原 @cloudflare/vitest-pool-workers 已改名 @cloudflare/vitest-plugin，
// 其内置 workerd 过旧，撑不住当前 compat date）。migrations/*.sql 由 test/apply-migrations.ts 灌进本地 D1。
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // 线上 wrangler.toml 可能把 ALLOW_REGISTRATION 设成 off（部署方配置），
            // 但测试基线需要开放注册；在这里显式注入 on，让测试不依赖部署文件内容。
            // 需要验证「关闭注册 + 邀请码」的用例会在自己的测试里临时改回 off 再还原。
            ALLOW_REGISTRATION: 'on',
          },
        },
      }),
    ],
    test: {
      testTimeout: 30_000,
      setupFiles: ['./test/apply-migrations.ts'],
      // 只跑 test/：console/ 有自己的 vitest（node 环境、纯函数单测），
      // 不能塞进 workerd 里跑，也避免 wrangler 配置里的 assets 影响 Worker 用例。
      include: ['test/**/*.test.ts'],
    },
  };
});
