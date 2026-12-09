/**
 * 构建控制台到 console/dist（wrangler 的 [build] 与 npm run deploy 共用）。
 * 没装依赖才 install；dist 比所有源文件新就跳过，避免每次 wrangler dev/deploy 都重编一遍。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const consoleDir = join(repo, 'console');
const dist = join(consoleDir, 'dist');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const shell = process.platform === 'win32';

function run(args, cwd) {
  console.log('[console] npm ' + args.join(' '));
  // Windows 上 npm 是 .cmd，Node 不能直接 execFile，必须交给 shell 解析。
  const result = spawnSync(npm, args, { cwd, stdio: 'inherit', shell });
  if (result.status !== 0) {
    console.error('[console] npm ' + args.join(' ') + ' 失败');
    process.exit(result.status ?? 1);
  }
}

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(full));
    else newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

if (!existsSync(join(consoleDir, 'node_modules'))) {
  const install = existsSync(join(consoleDir, 'package-lock.json')) ? 'ci' : 'install';
  run([install, '--include=dev', '--no-audit', '--no-fund'], consoleDir);
}

const built = join(dist, 'index.html');
const sourceMtime = newestMtime(consoleDir);
if (existsSync(built) && statSync(built).mtimeMs >= sourceMtime) {
  console.log('[console] dist 已是最新，跳过构建');
} else {
  run(['run', 'build'], consoleDir);
}
