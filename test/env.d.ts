// 测试注入的绑定：apply-migrations 用 TEST_MIGRATIONS 灌 D1。
// 这里全局合并 Cloudflare.Env（worker-configuration.d.ts 生成的同名接口），
// 这样 `import { env } from 'cloudflare:test'` 拿到的就是带 TEST_MIGRATIONS 的类型。
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: { name: string; queries: string[] }[];
  }
}
