import { applyD1Migrations, env } from 'cloudflare:test';

// 每个测试隔离栈开跑前执行一次，保证 users/sessions/... 都在。
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
