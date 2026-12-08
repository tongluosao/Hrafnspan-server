#!/usr/bin/env node
/**
 * 一条命令部署到自己的 Cloudflare 账号（Windows / Linux / macOS 通用）。
 * 流程：登录检查 -> D1 建库或复用 -> database_id 写回 wrangler.toml -> 远端迁移
 *      -> 构建控制台 -> wrangler deploy -> /healthz 自检。
 * 幂等：重复执行只重新迁移 + 重新部署，不会重复建库。
 * 依赖：Node >= 22（wrangler 与 fetch 都走它）。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const dbName = process.env.DB_NAME || 'hrafnspan';
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
// Windows 上 npx/npm 是 .cmd，Node 不能直接 execFile，必须交给 shell 解析。
const shell = process.platform === 'win32';

const say = (text) => console.log('\n== ' + text);
const fail = (text) => { console.error('\n!! ' + text); process.exit(1); };

function capture(args) {
  const result = spawnSync(npx, ['--yes', 'wrangler', ...args], {
    cwd: repo,
    encoding: 'utf8',
    shell,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new Error((result.stderr || '').trim() || 'wrangler ' + args.join(' ') + ' 失败');
  return result.stdout ?? '';
}

function run(args) {
  const result = spawnSync(npx, ['--yes', 'wrangler', ...args], { cwd: repo, stdio: 'inherit', shell });
  if (result.status !== 0) fail('wrangler ' + args.join(' ') + ' 失败');
  return result;
}

// 1) 登录检查：非交互环境不会弹浏览器，先把话说清楚。
say('检查 Cloudflare 登录状态');
try {
  capture(['whoami']);
} catch {
  fail('还没登录。先在本机跑一次：npx wrangler login（或在 CI 里设 CLOUDFLARE_API_TOKEN）');
}

// 2) D1：有就复用，没有才建。
say('查找 D1 数据库 ' + dbName);
const findDatabase = () => {
  try {
    const list = JSON.parse(capture(['d1', 'list', '--json']));
    if (!Array.isArray(list)) return '';
    const hit = list.find((db) => db && db.name === dbName);
    return hit && hit.uuid ? hit.uuid : '';
  } catch {
    return '';
  }
};

let databaseId = findDatabase();
if (!databaseId) {
  say('没有这个库，创建 ' + dbName);
  run(['d1', 'create', dbName]);
  databaseId = findDatabase();
  if (!databaseId) fail('建库后仍读不到 database_id，请手动把 wrangler d1 create 的输出粘进 wrangler.toml');
} else {
  say('已存在，复用');
}
console.log('database_id = ' + databaseId);

// 3) 写回 wrangler.toml：只替换 database_id 那一行，其余原样保留。
const configPath = join(repo, 'wrangler.toml');
const config = readFileSync(configPath, 'utf8');
const next = config.replace(/^database_id = ".*"$/m, 'database_id = "' + databaseId + '"');
if (next === config && !config.includes('database_id = "' + databaseId + '"')) {
  fail('wrangler.toml 里找不到 database_id 行，请手动填写');
}
writeFileSync(configPath, next);
console.log('wrangler.toml: database_id -> ' + databaseId);

// 4) 迁移：必须在 deploy 之前，否则第一个请求会因为缺表而 500。
say('应用远端数据库迁移');
run(['d1', 'migrations', 'apply', dbName, '--remote']);

// 5) 控制台：wrangler.toml 的 [assets] 指向 console/dist；先编一遍，失败信息比 deploy 阶段清楚。
say('构建控制台（console/ -> console/dist）');
{
  const result = spawnSync(process.execPath, [join(repo, 'scripts', 'build-console.mjs')], { stdio: 'inherit' });
  if (result.status !== 0) fail('控制台构建失败');
}

// 6) 部署。
say('部署 Worker');
const deployed = spawnSync(npx, ['--yes', 'wrangler', 'deploy'], {
  cwd: repo,
  encoding: 'utf8',
  shell,
  stdio: ['ignore', 'pipe', 'inherit'],
});
process.stdout.write(deployed.stdout ?? '');
if (deployed.status !== 0) fail('wrangler deploy 失败');

const url = (deployed.stdout ?? '').match(/https:\/\/[a-z0-9._-]+\.workers\.dev/gi)?.pop() ?? '';

// 7) 自检：/healthz 200 才说明 D1 绑定与路由都通了。
if (url) {
  say('自检 ' + url + '/healthz');
  try {
    const response = await fetch(url + '/healthz');
    const body = await response.text();
    console.log(body);
    if (!response.ok) fail('/healthz 返回 ' + response.status);
  } catch (error) {
    fail('/healthz 自检失败：' + (error instanceof Error ? error.message : String(error)));
  }
  console.log('\n部署完成：' + url);
  console.log('打开它注册第一个账号：该账号自动成为管理员，随后服务端会自动关闭公开注册（转为仅邀请码；部署时显式设 ALLOW_REGISTRATION=on 的除外）。');
} else {
  console.log('\n部署完成（没能从输出里认出 URL，去 Cloudflare 控制台看一眼）');
}
