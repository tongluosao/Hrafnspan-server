/** Shared, idempotent D1 bootstrap for local deploys and Workers Builds. */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));

function wrangler(args) {
  const result = spawnSync(process.execPath, [join(repo, 'node_modules/wrangler/bin/wrangler.js'), ...args], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message || result.stderr?.trim() || `wrangler ${args.join(' ')} 失败`);
  }
  return result.stdout || '';
}

export function prepareDatabase({ directory = repo, command = wrangler, log = console.log } = {}) {
  const configPath = join(directory, 'wrangler.toml');
  const config = readFileSync(configPath, 'utf8');
  // Only update DB's section; leave any other database bindings untouched.
  const section = config.match(/^\[\[d1_databases\]\][\s\S]*?(?=^\[|$(?![\s\S]))/gm)
    ?.find((part) => /^binding\s*=\s*"DB"\s*$/m.test(part));
  const dbName = section?.match(/^database_name\s*=\s*"([a-zA-Z0-9_-]+)"\s*$/m)?.[1];
  if (!dbName || !/^database_id\s*=\s*"[^"]*"/m.test(section)) {
    throw new Error('wrangler.toml 缺少 DB 的 database_name 或 database_id');
  }
  const find = () => {
    // A permission/API failure must stop deployment, never masquerade as an absent database.
    const databases = JSON.parse(command(['d1', 'list', '--json']));
    if (!Array.isArray(databases)) throw new Error('D1 数据库列表格式异常');
    return databases.find((db) => db.name === dbName)?.uuid;
  };
  log(`[D1] 查找数据库 ${dbName}`);
  let id = find();
  if (!id) {
    log(`[D1] 创建数据库 ${dbName}`);
    try {
      command(['d1', 'create', dbName]);
    } catch (error) {
      // Another concurrent deployment may have created it after our initial lookup.
      id = find();
      if (!id) throw error;
    }
    id ||= find();
  }
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('无法获取有效的 D1 database_id');
  const updated = section.replace(/^database_id\s*=\s*"[^"]*"/m, `database_id = "${id}"`);
  if (updated !== section) writeFileSync(configPath, config.replace(section, updated));
  log(`[D1] 绑定 DB → ${dbName} (${id})`);
  log(command(['d1', 'migrations', 'apply', 'DB', '--remote', '--force']));
  return id;
}
