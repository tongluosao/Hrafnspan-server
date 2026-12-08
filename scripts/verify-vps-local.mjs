#!/usr/bin/env node
/**
 * vps 档本地联调：wrangler dev + 本地 D1，一条命令跑完
 * 「保存 → 校验 → 控制台/API 下发 → 健康检查 → 审计导出」。
 *
 * 约束（与仓库 CONTRIBUTING / 任务书一致）：
 * - 不碰仓库的 .wrangler：D1/DO 状态放在系统临时目录，用 --persist-to 指过去；
 * - 不部署、不 apply 远端迁移，只用 --local；
 * - 端口默认 8898，可用 --port 覆盖；
 * - 只 kill 自己 spawn 的 wrangler 进程树，不动别人的进程。
 *
 * 用法：
 *   node scripts/verify-vps-local.mjs
 *   node scripts/verify-vps-local.mjs --port 8898
 *
 * 输出每步 PASS/FAIL；失败时打印失败断言与最近 80 行 wrangler 日志，退出码 1。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const wrangler = path.join(repo, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const PASSWORD = 'correct horse battery staple';

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const port = Number(argValue('--port', '8898'));
const base = `http://127.0.0.1:${port}`;
const persistDir = await mkdtemp(path.join(tmpdir(), 'hrafnspan-vps-local-'));
const logs = [];
let child = null;
let probeServer = null;
let checks = 0;

function record(line) {
  logs.push(...String(line).replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/));
  if (logs.length > 4000) logs.splice(0, logs.length - 4000);
}

function pass(message) {
  checks += 1;
  console.log(`PASS ${message}`);
}

function fail(message) {
  console.error(`FAIL ${message}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  assert(a === b, `${message}\n  actual:   ${a}\n  expected: ${b}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError}` : ''}`);
}

async function fetchJson(pathname, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(base + pathname, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { response, body, text };
}

function sessionFrom(response) {
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  for (const raw of setCookies) {
    const match = /(?:^|,\s*)orm_session=([^;,\s]+)/.exec(raw);
    if (match) return `orm_session=${match[1]}`;
  }
  return '';
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(chosen));
    });
  });
}

async function startProbeServer() {
  return await new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function runMigrations() {
  console.log(`[vps-local] 应用迁移到临时 D1：${persistDir}`);
  const result = spawnSync(
    process.execPath,
    [wrangler, 'd1', 'migrations', 'apply', 'hrafnspan', '--local', '--persist-to', persistDir, '-y'],
    { cwd: repo, env: process.env, encoding: 'utf8' },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) {
    throw new Error(`wrangler d1 migrations apply 失败（exit ${result.status}）\n${output.slice(-4000)}`);
  }
  assert(
    /commands executed successfully/.test(output) && !/❌/.test(output),
    `迁移输出里没有成功标记：\n${output.slice(-2000)}`,
  );
  pass('本地 D1 迁移应用完成（未碰远端）');
}

function startDev() {
  console.log(`[vps-local] 启动 wrangler dev：${base}（persist=${persistDir}）`);
  child = spawn(
    process.execPath,
    [
      wrangler,
      'dev',
      '--local',
      '--ip', '127.0.0.1',
      '--port', String(port),
      '--inspector-port', '0',
      '--persist-to', persistDir,
      '--var', 'ALLOW_REGISTRATION:on',
      '--var', 'RELAY_PROBE:on',
      '--var', 'RELAY_PROBE_TIMEOUT_MS:500',
    ],
    {
      cwd: repo,
      env: {
        ...process.env,
        CI: '1',
        NO_COLOR: '1',
        WRANGLER_SEND_METRICS: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', record);
  child.stderr.on('data', record);
  child.on('exit', (code) => {
    if (code !== null && code !== 0) record(`[vps-local] wrangler dev exited with ${code}`);
  });
}

async function waitReady() {
  await waitFor(async () => {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`wrangler dev 提前退出（exit ${child.exitCode}）`);
    }
    const response = await fetch(base + '/healthz');
    return response.status === 200;
  }, 90_000, 'wrangler dev /healthz 200');
  pass('wrangler dev 已就绪（/healthz 200）');
}

function stopDev() {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // 只杀自己 spawn 的进程树（wrangler -> workerd），按 PID 精确匹配。
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}

async function main() {
  const healthPre = await fetch(base + '/healthz').then(() => true).catch(() => false);
  assert(!healthPre, `${base} 已被占用；请换 --port（不要 kill 别人的进程）`);

  runMigrations();
  startDev();
  await waitReady();

  // 1) 首个账号 = 管理员；注册开关用 --var 临时打开，不改 wrangler.toml。
  const email = `vps-local-${Date.now()}@example.test`;
  const registered = await fetchJson('/api/auth/register', {
    method: 'POST',
    body: { email, password: PASSWORD },
  });
  assert(
    registered.response.status === 201,
    `注册失败：${registered.response.status} ${registered.text}`,
  );
  assertEqual(registered.body?.user?.role, 'admin', '首个账号应为 admin');
  pass('本地首个账号注册为管理员');

  const loggedIn = await fetchJson('/api/auth/login', {
    method: 'POST',
    body: { email, password: PASSWORD },
  });
  assert(loggedIn.response.status === 200, `登录失败：${loggedIn.response.status} ${loggedIn.text}`);
  const cookie = sessionFrom(loggedIn.response);
  const csrf = loggedIn.body?.session?.csrf;
  assert(cookie.startsWith('orm_session='), '登录响应没有 orm_session Cookie');
  assert(typeof csrf === 'string' && csrf.length > 0, '登录响应没有 CSRF token');
  const authed = { cookie, 'x-csrf-token': csrf };
  pass('管理员登录成功（Cookie + CSRF）');

  // 2) 起一个本地 TCP 监听模拟「可达的 vps relay」，让 RELAY_PROBE=on 能真的握手成功。
  const probe = await startProbeServer();
  probeServer = probe.server;
  const relayUrl = 'relay-vps.example.com:9802';
  const relayAddr = `127.0.0.1:${probe.port}`;
  const startedAt = Date.now();

  const saved = await fetchJson('/api/admin/settings', {
    method: 'PUT',
    headers: authed,
    body: { values: { RELAY_MODE: 'vps', RELAY_URL: relayUrl, RELAY_ADDR: relayAddr } },
  });
  assert(saved.response.status === 200, `保存失败：${saved.response.status} ${saved.text}`);
  const item = (key) => saved.body.items.find((entry) => entry.key === key);
  for (const [key, value] of [['RELAY_MODE', 'vps'], ['RELAY_URL', relayUrl], ['RELAY_ADDR', relayAddr]]) {
    assert(item(key)?.source === 'db', `${key} 的来源应为 db，实际 ${item(key)?.source}`);
    assert(item(key)?.value === value, `${key} 保存后的值不一致`);
  }
  pass('保存 vps 配置（来源 = 数据库，值回读一致）');

  const listed = await fetchJson('/api/admin/settings', { headers: { cookie } });
  assert(listed.response.status === 200, `GET settings 失败：${listed.response.status}`);
  for (const [key, value] of [['RELAY_URL', relayUrl], ['RELAY_ADDR', relayAddr]]) {
    assert(
      listed.body.items.find((entry) => entry.key === key)?.value === value,
      `GET settings 的 ${key} 与保存值不一致`,
    );
  }
  pass('重新 GET /api/admin/settings 读回一致');

  const relay = await fetchJson('/api/relay', { headers: { cookie } });
  assert(relay.response.status === 200, `GET /api/relay 失败：${relay.response.status}`);
  assertEqual(relay.body, { mode: 'vps', relay: { url: relayUrl, addr: relayAddr } }, '/api/relay 下发值不一致');
  pass('GET /api/relay 下发值与保存值逐字一致');

  const health = await fetchJson('/healthz');
  assert(health.response.status === 200, `/healthz 失败：${health.response.status}`);
  assertEqual(health.body.relayMode, 'vps', '/healthz relayMode 应为 vps');
  assert(health.body.relayOk === true, '/healthz 在可达端点 + RELAY_PROBE=on 时应为 relayOk:true');
  pass('/healthz relayMode=vps、relayOk=true（真实 TCP 探测通过）');

  // 3) 审计：列表里 detail 被脱敏（前 8 位 + …），原始值不进审计。
  const audits = await fetchJson('/api/audit?action=settings_updated&page=1&pageSize=50', {
    headers: { cookie },
  });
  assert(audits.response.status === 200, `GET /api/audit 失败：${audits.response.status}`);
  assert(audits.body.total >= 1, '审计里没有 settings_updated');
  const updateEvent = audits.body.events[0];
  assertEqual(updateEvent.action, 'settings_updated', '最新审计动作应为 settings_updated');
  assert(
    String(updateEvent.deviceId).startsWith('RELAY_AD') && String(updateEvent.deviceId).endsWith('…'),
    `审计 detail 应按 deviceId 规则脱敏，实际 ${updateEvent.deviceId}`,
  );
  assert(
    !JSON.stringify(audits.body).includes(relayAddr) && !JSON.stringify(audits.body).includes(relayUrl),
    '审计 JSON 里出现了中继地址值',
  );
  pass('审计 settings_updated 存在，detail 脱敏且不含值');

  // 4) CSV：表头/行数/顺序/时间过滤，并与 JSON total 对齐。
  const from = startedAt - 60_000;
  const to = Date.now() + 60_000;
  const csvResponse = await fetch(
    `${base}/api/audit?format=csv&action=settings_updated&from=${from}&to=${to}`,
    { headers: { cookie } },
  );
  assert(csvResponse.status === 200, `CSV 导出失败：${csvResponse.status}`);
  assert(
    csvResponse.headers.get('content-type') === 'text/csv; charset=utf-8',
    `CSV content-type 不对：${csvResponse.headers.get('content-type')}`,
  );
  const csvText = (await csvResponse.text()).replace(/^\uFEFF/, '');
  const csvLines = csvText.split('\r\n').filter((line) => line.length > 0);
  assertEqual(csvLines[0], 'ts,email,action,deviceId', 'CSV 表头/字段顺序不对');
  const ranged = await fetchJson(
    `/api/audit?action=settings_updated&from=${from}&to=${to}&page=1&pageSize=200`,
    { headers: { cookie } },
  );
  assert(
    csvLines.length - 1 === ranged.body.total,
    `CSV 数据行 ${csvLines.length - 1} != JSON total ${ranged.body.total}`,
  );
  for (const line of csvLines.slice(1)) {
    assert(line.split(',').length === 4, `CSV 行列数不是 4：${line}`);
    assert(line.includes(',settings_updated,'), `CSV 行不是 settings_updated：${line}`);
    assert(!line.includes(relayAddr) && !line.includes(relayUrl), 'CSV 里出现了中继地址值');
  }
  pass(`审计 CSV：表头固定、时间过滤后 ${csvLines.length - 1} 行 == JSON total、无值外泄`);

  // 5) 不可达：关掉本地监听，/healthz 变 false，但 /api/relay 仍按设计 200 下发。
  await new Promise((resolve) => probeServer.close(resolve));
  probeServer = null;
  const unreachable = await waitFor(async () => {
    const current = await fetchJson('/healthz');
    return current.body?.relayOk === false ? current : null;
  }, 10_000, '/healthz relayOk=false（端点关闭后）');
  assertEqual(unreachable.body.relayMode, 'vps', '不可达时 relayMode 仍应为 vps');
  const relayStill = await fetchJson('/api/relay', { headers: { cookie } });
  assertEqual(relayStill.body, { mode: 'vps', relay: { url: relayUrl, addr: relayAddr } }, '不可达时 /api/relay 应继续下发配置');
  await waitFor(async () => logs.some((line) => line.includes('relay.vps_unreachable')), 5_000, '日志 relay.vps_unreachable');
  pass('端点不可达：/healthz relayOk=false + 日志 relay.vps_unreachable，/api/relay 仍 200 下发');

  // 6) 格式非法：整单拒绝（前面的 RELAY_MODE 不能被写进去），错误文案明确。
  const rejected = await fetchJson('/api/admin/settings', {
    method: 'PUT',
    headers: authed,
    body: { values: { RELAY_MODE: 'off', RELAY_URL: 'tcp://relay.example.com:9802' } },
  });
  assert(rejected.response.status === 400, `非法地址应 400，实际 ${rejected.response.status}`);
  assertEqual(rejected.body?.error, 'invalid_relay_endpoint', '非法地址的错误码不对');
  assertEqual(rejected.body?.key, 'RELAY_URL', '非法地址应带 key=RELAY_URL');
  assert(
    typeof rejected.body?.message === 'string' && rejected.body.message.includes('host:port'),
    `错误文案应说明 host:port，实际 ${rejected.body?.message}`,
  );
  const afterReject = await fetchJson('/api/admin/settings', { headers: { cookie } });
  assert(
    afterReject.body.items.find((entry) => entry.key === 'RELAY_MODE')?.value === 'vps',
    '非法 PUT 把前面的 RELAY_MODE 写进去了（整单拒绝失效）',
  );
  assertEqual(
    (await fetchJson('/api/relay', { headers: { cookie } })).body,
    { mode: 'vps', relay: { url: relayUrl, addr: relayAddr } },
    '非法 PUT 后 /api/relay 的值被改动',
  );
  pass('格式非法：400 invalid_relay_endpoint + 文案含 host:port，整单拒绝且下发不变');

  // 7) 控制台静态资源同源可访问（页面逻辑由 console:test 的 SSR 用例覆盖）。
  const index = await fetch(base + '/');
  assert(index.status === 200, `控制台首页失败：${index.status}`);
  assert((index.headers.get('content-type') ?? '').includes('text/html'), '控制台首页不是 HTML');
  const doc = await fetch(base + '/docs/relay-turn.md');
  assert(doc.status === 200, `同源文档失败：${doc.status}`);
  pass('控制台首页与 /docs/relay-turn.md 同源可访问');

  console.log(`\nvps-local: PASS（${checks} 项检查）`);
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
  console.error('\n--- wrangler dev 最近日志 ---');
  console.error(logs.slice(-80).join('\n'));
  process.exitCode = 1;
} finally {
  if (probeServer) await new Promise((resolve) => probeServer.close(resolve));
  stopDev();
  // 给 wrangler/workerd 一点时间释放文件句柄，再删临时状态。
  await sleep(500);
  try {
    await rm(persistDir, { recursive: true, force: true });
  } catch {
    // Windows 上 workerd 可能还占着文件；临时目录留给系统清理即可。
  }
}
