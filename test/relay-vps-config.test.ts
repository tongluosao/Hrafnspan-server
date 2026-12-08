import { SELF, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { invalidateSettingsCache } from '../src/lib/settings';
import { authedHeaders, signUp } from './helpers';
import type { LoginResult } from './helpers';

/**
 * vps 档真实配置联调：同一条配置在 PUT/GET /api/admin/settings、GET /api/relay、/healthz 与 audit 上一致。
 * 另锁事务性：一次 PUT 里前面的键合法、后面的键非法时整单拒绝，不留「400 + 半截已保存」。
 */

interface SettingsItem {
  key: string;
  secret: boolean;
  source: 'db' | 'env' | 'unset';
  hasValue: boolean;
  value?: string;
}

interface SettingsBody {
  ok: boolean;
  kekConfigured: boolean;
  items: SettingsItem[];
}

interface ErrorBody {
  ok: boolean;
  error: string;
  message: string;
  key?: string;
  missing?: string[];
  invalid?: string[];
  errorDetail?: string;
}

const mutableEnv = env as unknown as Record<string, string | undefined>;
const TOUCHED = ['RELAY_MODE', 'RELAY_URL', 'RELAY_ADDR', 'RELAY_PROBE', 'RELAY_PROBE_TIMEOUT_MS'] as const;
const ORIGINAL: Record<string, string | undefined> = Object.fromEntries(
  TOUCHED.map((key) => [key, mutableEnv[key]]),
);

function restoreEnv(): void {
  for (const key of TOUCHED) {
    const original = ORIGINAL[key];
    if (original === undefined) delete mutableEnv[key];
    else mutableEnv[key] = original;
  }
}

let admin: LoginResult;

beforeAll(async () => {
  admin = await signUp('vps-config-admin@example.com');
  expect(admin.body.user?.role).toBe('admin');
});

beforeEach(async () => {
  // 这个文件独占一个 D1（vitest 的隔离存储），清表即可让每个用例从干净状态开始。
  await env.DB.prepare('DELETE FROM settings').run();
  await env.DB.prepare('DELETE FROM audit').run();
  invalidateSettingsCache();
  restoreEnv();
});

function putSettings(body: unknown): Promise<Response> {
  return SELF.fetch('https://example.com/api/admin/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...authedHeaders(admin) },
    body: JSON.stringify(body),
  });
}

function getSettings(): Promise<Response> {
  return SELF.fetch('https://example.com/api/admin/settings', { headers: authedHeaders(admin) });
}

function getRelay(): Promise<Response> {
  return SELF.fetch('https://example.com/api/relay', { headers: { cookie: admin.cookie } });
}

function getHealthz(): Promise<Response> {
  return SELF.fetch('https://example.com/healthz');
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function item(body: SettingsBody, key: string): SettingsItem | undefined {
  return body.items.find((entry) => entry.key === key);
}

async function settingsRows(): Promise<Array<{ key: string; value: string; updated_by: string | null }>> {
  const result = await env.DB.prepare('SELECT key, value, updated_by FROM settings ORDER BY key')
    .all<{ key: string; value: string; updated_by: string | null }>();
  return result.results ?? [];
}

interface AuditRow {
  user_id: string | null;
  action: string;
  device_id: string | null;
}

async function auditRows(action?: string): Promise<AuditRow[]> {
  const statement = action
    ? env.DB.prepare('SELECT user_id, action, device_id FROM audit WHERE action = ? ORDER BY ts DESC, id DESC').bind(action)
    : env.DB.prepare('SELECT user_id, action, device_id FROM audit ORDER BY ts DESC, id DESC');
  const result = await statement.all<AuditRow>();
  return result.results ?? [];
}

const VPS_URL = 'relay-vps.example.com:9802';
const VPS_ADDR = '203.0.113.9:9802';

describe('a. 保存 → 校验 → 下发 → 健康检查 全链路一致', () => {
  it('管理台保存 vps 配置后，settings/relay/healthz 三处是同一份值，且审计只记键名', async () => {
    const saved = await putSettings({
      values: {
        RELAY_MODE: 'vps',
        RELAY_URL: VPS_URL,
        RELAY_ADDR: VPS_ADDR,
      },
    });
    expect(saved.status).toBe(200);
    const savedBody = await readJson<SettingsBody>(saved);
    expect(savedBody.ok).toBe(true);
    for (const [key, value] of [
      ['RELAY_MODE', 'vps'],
      ['RELAY_URL', VPS_URL],
      ['RELAY_ADDR', VPS_ADDR],
    ] as const) {
      const entry = item(savedBody, key);
      expect(entry?.source, key).toBe('db');
      expect(entry?.hasValue, key).toBe(true);
      expect(entry?.value, key).toBe(value);
    }

    // 重新 GET：不是把 PUT 的响应原样返回，而是真的从 D1 读回（含来源判定）。
    const listed = await readJson<SettingsBody>(await getSettings());
    expect(item(listed, 'RELAY_URL')?.source).toBe('db');
    expect(item(listed, 'RELAY_URL')?.value).toBe(VPS_URL);
    expect(item(listed, 'RELAY_ADDR')?.value).toBe(VPS_ADDR);

    // 客户端拿到的就是保存的值，逐字一致（不 trim 之外的任何改写）。
    const relay = await getRelay();
    expect(relay.status).toBe(200);
    expect(await readJson<unknown>(relay)).toEqual({
      mode: 'vps',
      relay: { url: VPS_URL, addr: VPS_ADDR },
    });

    // /healthz 报模式与健康；默认不开 RELAY_PROBE，所以这里只要求格式合法。
    const health = await readJson<{ relayMode: string; relayOk: boolean }>(await getHealthz());
    expect(health.relayMode).toBe('vps');
    expect(health.relayOk).toBe(true);
    expect(mutableEnv.RELAY_PROBE).toBeUndefined();

    // 审计：一条 settings_updated，detail 是排序后的键名，不含任何值。
    const audits = await auditRows('settings_updated');
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(admin.body.user!.id);
    expect(audits[0]?.device_id).toBe('RELAY_ADDR,RELAY_MODE,RELAY_URL');
    const raw = JSON.stringify(audits);
    expect(raw).not.toContain(VPS_URL);
    expect(raw).not.toContain(VPS_ADDR);
  });
});

describe('b. 格式非法：错误文案明确，整单拒绝且不写半截', () => {
  it('一次 PUT 里 RELAY_MODE 合法、RELAY_URL 非法：400 后模式和地址都保持原值', async () => {
    // 先存一份合法配置，作为「拒绝后必须保持不变」的基线。
    const baseline = await putSettings({
      values: { RELAY_MODE: 'vps', RELAY_URL: VPS_URL, RELAY_ADDR: VPS_ADDR },
    });
    expect(baseline.status).toBe(200);

    const rejected = await putSettings({
      values: {
        // 故意把合法的键放在前面：旧实现会先写 RELAY_MODE，再因 RELAY_URL 非法返回 400。
        RELAY_MODE: 'off',
        RELAY_URL: 'tcp://relay.example.com:9802',
      },
    });
    expect(rejected.status).toBe(400);
    const error = await readJson<ErrorBody>(rejected);
    expect(error.error).toBe('invalid_relay_endpoint');
    expect(error.key).toBe('RELAY_URL');
    expect(error.message).toContain('host:port');
    expect(error.message).toContain('scheme');

    // 整单拒绝：RELAY_MODE 仍是 vps，RELAY_URL/ADDR 仍是旧值。
    const rows = await settingsRows();
    expect(rows.map((row) => row.key)).toEqual(['RELAY_ADDR', 'RELAY_MODE', 'RELAY_URL']);
    expect(rows.find((row) => row.key === 'RELAY_MODE')?.value).toBe('vps');
    expect(rows.find((row) => row.key === 'RELAY_URL')?.value).toBe(VPS_URL);
    expect(rows.find((row) => row.key === 'RELAY_ADDR')?.value).toBe(VPS_ADDR);

    const listed = await readJson<SettingsBody>(await getSettings());
    expect(item(listed, 'RELAY_MODE')?.value).toBe('vps');
    expect(item(listed, 'RELAY_URL')?.value).toBe(VPS_URL);

    // 配置仍可用：下发不变、健康检查仍按 vps 判断。
    expect(await readJson<unknown>(await getRelay())).toEqual({
      mode: 'vps',
      relay: { url: VPS_URL, addr: VPS_ADDR },
    });
    expect((await readJson<{ relayMode: string }>(await getHealthz())).relayMode).toBe('vps');

    // 被拒的请求没有改库，因此也不该多出一条 settings_updated。
    expect(await auditRows('settings_updated')).toHaveLength(1);
  });

  it('缺端口的 RELAY_ADDR 同样被拒，错误里带 key，值不回显', async () => {
    const rejected = await putSettings({ values: { RELAY_ADDR: 'relay.example.com' } });
    expect(rejected.status).toBe(400);
    const text = await rejected.text();
    const error = JSON.parse(text) as ErrorBody;
    expect(error.error).toBe('invalid_relay_endpoint');
    expect(error.key).toBe('RELAY_ADDR');
    expect(error.message).toContain('host:port');
    expect(text).not.toContain('relay.example.com');
    expect(await settingsRows()).toHaveLength(0);
  });
});

describe('c. 变量缺失/环境变量非法：/api/relay 的错误文案仍只报变量名', () => {
  it('vps 模式缺两个地址：500 按 missing 报；healthz relayOk:false；不回显值', async () => {
    mutableEnv.RELAY_MODE = 'vps';
    delete mutableEnv.RELAY_URL;
    delete mutableEnv.RELAY_ADDR;
    try {
      const response = await getRelay();
      expect(response.status).toBe(500);
      const text = await response.text();
      const error = JSON.parse(text) as ErrorBody;
      expect(error.error).toBe('relay_misconfigured');
      expect(error.missing).toEqual(['RELAY_URL', 'RELAY_ADDR']);
      expect(error.invalid).toEqual([]);
      expect(error.errorDetail).toContain('vps 模式需要');

      const health = await readJson<{ relayMode: string; relayOk: boolean }>(await getHealthz());
      expect(health.relayMode).toBe('vps');
      expect(health.relayOk).toBe(false);
    } finally {
      restoreEnv();
    }
  });
});
