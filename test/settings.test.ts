import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateSettingsCache } from '../src/lib/settings';
import {
  authedHeaders,
  DEFAULT_PASSWORD,
  login,
  postJson,
  readJson,
  signUp,
} from './helpers';

/** 运行时配置：只有管理员能读写；机密落库是 v1:<iv>:<ct>；库里值优先于环境变量；GET 不回显机密。 */

interface SettingsBody {
  ok: boolean;
  kekConfigured: boolean;
  items: Array<{ key: string; secret: boolean; source: string; hasValue: boolean; value?: string }>;
}

interface ErrorBody {
  ok: boolean;
  error: string;
}

const mutableEnv = env as unknown as Record<string, string | undefined>;
const ORIGINAL_KEK = mutableEnv.CONFIG_KEK;

/** 边界用例会临时改这些环境变量，逐个记下原值，跑完还原（测试共用同一个 isolate）。 */
const TOUCHED_ENV_KEYS = ['RELAY_MODE', 'RELAY_URL', 'RELAY_ADDR', 'TURN_TTL_SECONDS', 'TURN_KEY_SECRET'] as const;
const ORIGINAL_ENV: Record<string, string | undefined> = Object.fromEntries(
  TOUCHED_ENV_KEYS.map((key) => [key, mutableEnv[key]]),
);

function restoreEnv(): void {
  for (const key of TOUCHED_ENV_KEYS) {
    const original = ORIGINAL_ENV[key];
    if (original === undefined) delete mutableEnv[key];
    else mutableEnv[key] = original;
  }
}

function putSettings(
  body: unknown,
  headers: Record<string, string>,
): Promise<Response> {
  return SELF.fetch('https://example.com/api/admin/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function getSettings(headers: Record<string, string>): Promise<Response> {
  return SELF.fetch('https://example.com/api/admin/settings', { headers });
}

let admin: Awaited<ReturnType<typeof signUp>>;

beforeAll(async () => {
  // 同一个文件共享 D1：只在开头建一次管理员（users 为空时首个账号是 admin）。
  admin = await signUp('settings-owner@example.com');
});

beforeEach(() => {
  // afterEach 会还原，所以每个用例都要重新摆（否则除第一个之外都拿不到 KEK）。
  mutableEnv.CONFIG_KEK = 'test-config-kek-0123456789';
});

afterEach(() => {
  mutableEnv.CONFIG_KEK = ORIGINAL_KEK;
  if (ORIGINAL_KEK === undefined) delete mutableEnv.CONFIG_KEK;
});

describe('权限', () => {
  it('未登录 401，普通账号 403', async () => {
    const anonymous = await getSettings({});
    expect(anonymous.status).toBe(401);

    const staff = await signUp('settings-staff@example.com');
    const denied = await getSettings(authedHeaders(staff));
    expect(denied.status).toBe(403);
    expect((await readJson<ErrorBody>(denied)).error).toBe('admin_required');
  });

  it('未知键被拒，不会往库里塞任意 key', async () => {
    const response = await putSettings(
      { values: { NOT_A_SETTING: 'x' } },
      authedHeaders(admin),
    );
    expect(response.status).toBe(400);
    expect((await readJson<ErrorBody>(response)).error).toBe('unknown_key');
  });
});

describe('读写与优先级', () => {
  it('普通配置写库后 GET 能读回；删掉后回落到环境变量', async () => {
    mutableEnv.EMAIL_FROM = 'env@example.test';

    const saved = await putSettings(
      { values: { EMAIL_FROM: 'Hrafnspan <db@example.test>' } },
      authedHeaders(admin),
    );
    expect(saved.status).toBe(200);
    const afterSave = await readJson<SettingsBody>(saved);
    const item = afterSave.items.find((entry) => entry.key === 'EMAIL_FROM');
    expect(item?.source).toBe('db');
    expect(item?.value).toBe('Hrafnspan <db@example.test>');

    const removed = await putSettings({ values: { EMAIL_FROM: null } }, authedHeaders(admin));
    const afterRemove = await readJson<SettingsBody>(removed);
    const fallback = afterRemove.items.find((entry) => entry.key === 'EMAIL_FROM');
    expect(fallback?.source).toBe('env');
    expect(fallback?.value).toBe('env@example.test');
    delete mutableEnv.EMAIL_FROM;
  });
});

describe('机密', () => {
  it('RESEND_API_KEY 以密文落库；GET 只显示已配置，不回显值', async () => {
    const secret = 're_live_should_never_leak';
    const saved = await putSettings(
      { values: { RESEND_API_KEY: secret } },
      authedHeaders(admin),
    );
    expect(saved.status).toBe(200);
    const body = await readJson<SettingsBody>(saved);
    const item = body.items.find((entry) => entry.key === 'RESEND_API_KEY');
    expect(item?.secret).toBe(true);
    expect(item?.hasValue).toBe(true);
    expect(item?.value).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(secret);

    const row = await env.DB.prepare('SELECT value, is_secret FROM settings WHERE key = ?')
      .bind('RESEND_API_KEY')
      .first<{ value: string; is_secret: number }>();
    expect(row?.is_secret).toBe(1);
    expect(row?.value).toMatch(/^v1:/);
    expect(row?.value).not.toContain(secret);
  });

  it('没有 CONFIG_KEK 时拒绝写机密（不能悄悄存明文）', async () => {
    delete mutableEnv.CONFIG_KEK;
    const response = await putSettings(
      { values: { TURN_KEY_SECRET: 'turn-secret-value' } },
      authedHeaders(admin),
    );
    expect(response.status).toBe(400);
    expect((await readJson<ErrorBody>(response)).error).toBe('kek_missing');
  });
});

describe('CSRF 与健康检查', () => {
  it('PUT 缺 CSRF 一律 403，即使 Cookie 有效', async () => {
    const headers = authedHeaders(admin);
    const response = await putSettings(
      { values: { EMAIL_FROM: 'x@example.test' } },
      { cookie: headers.cookie },
    );
    expect(response.status).toBe(403);
    expect((await readJson<ErrorBody>(response)).error).toBe('csrf_invalid');
  });

  it('healthz 报实际生效的中继模式（D1 优先于环境变量）', async () => {
    const saved = await putSettings({ values: { RELAY_MODE: 'vps' } }, authedHeaders(admin));
    expect(saved.status).toBe(200);
    const health = await SELF.fetch('https://example.com/healthz');
    expect((await readJson<{ relayMode: string }>(health)).relayMode).toBe('vps');

    await putSettings({ values: { RELAY_MODE: null } }, authedHeaders(admin));
    const after = await SELF.fetch('https://example.com/healthz');
    // 测试环境的 wrangler 变量是 off；库里删掉后应回落到它。
    expect((await readJson<{ relayMode: string }>(after)).relayMode).toBe('off');
  });

  it('RELAY_MODE 完全没配时按 off 处理，不变成 misconfigured', async () => {
    await putSettings({ values: { RELAY_MODE: null } }, authedHeaders(admin));
    const savedEnv = mutableEnv.RELAY_MODE;
    delete mutableEnv.RELAY_MODE;
    try {
      const relay = await SELF.fetch('https://example.com/api/relay', {
        headers: authedHeaders(admin),
      });
      expect(relay.status).toBe(200);
      expect((await readJson<{ mode: string }>(relay)).mode).toBe('off');
    } finally {
      if (savedEnv !== undefined) mutableEnv.RELAY_MODE = savedEnv;
    }
  });
});

/**
 * source 判定的边界：库里「有一行」不等于运行时「有值」——空串/纯空白、解不开的密文、
 * NULL（0009 后不可达）都等同没配，source 必须是 env/unset。
 */
describe('source 判定的边界情况', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM settings').run();
    invalidateSettingsCache();
  });

  afterEach(async () => {
    await env.DB.prepare('DELETE FROM settings').run();
    invalidateSettingsCache();
    restoreEnv();
  });

  it('库里存空串：source 回落 env，运行时也真的用环境变量（空行不遮蔽 env）', async () => {
    mutableEnv.RELAY_MODE = 'vps';
    mutableEnv.RELAY_URL = 'relay.env-only.test:9802';
    mutableEnv.RELAY_ADDR = '203.0.113.10:9802';
    await env.DB.prepare(
      `INSERT INTO settings (key, value, is_secret, updated_at, updated_by)
       VALUES ('RELAY_MODE', '', 0, ?, 'manual-sql')`,
    )
      .bind(Date.now())
      .run();
    invalidateSettingsCache();

    const body = await readJson<SettingsBody>(await getSettings(authedHeaders(admin)));
    const item = body.items.find((entry) => entry.key === 'RELAY_MODE');
    expect(item?.source).toBe('env');
    expect(item?.hasValue).toBe(true);
    expect(item?.value).toBe('vps');

    // 关键：source 与运行时行为必须一致——/api/relay 走 vps，而不是把空串当成模式名。
    const relay = await SELF.fetch('https://example.com/api/relay', { headers: authedHeaders(admin) });
    expect(relay.status).toBe(200);
    expect((await readJson<{ mode: string }>(relay)).mode).toBe('vps');
  });

  it('库里存纯空白：同样视为没配（source=unset、hasValue=false）', async () => {
    delete mutableEnv.TURN_TTL_SECONDS;
    await env.DB.prepare(
      `INSERT INTO settings (key, value, is_secret, updated_at, updated_by)
       VALUES ('TURN_TTL_SECONDS', '   ', 0, ?, 'manual-sql')`,
    )
      .bind(Date.now())
      .run();
    invalidateSettingsCache();

    const body = await readJson<SettingsBody>(await getSettings(authedHeaders(admin)));
    const item = body.items.find((entry) => entry.key === 'TURN_TTL_SECONDS');
    expect(item?.source).toBe('unset');
    expect(item?.hasValue).toBe(false);
    expect(item?.value).toBeUndefined();
  });

  it('机密解不开（KEK 与密文不匹配）：source 不算 db，按未配置处理并记 decrypt_failed', async () => {
    const secret = 'turn-secret-must-not-leak';
    const saved = await putSettings({ values: { TURN_KEY_SECRET: secret } }, authedHeaders(admin));
    expect(saved.status).toBe(200);

    // 换一把 KEK：等同部署时填错，或轮换密钥后没有重新保存机密。
    mutableEnv.CONFIG_KEK = 'rotated-wrong-kek-0123456789';
    invalidateSettingsCache();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const body = await readJson<SettingsBody>(await getSettings(authedHeaders(admin)));
      const item = body.items.find((entry) => entry.key === 'TURN_KEY_SECRET');
      expect(item?.secret).toBe(true);
      expect(item?.source).toBe('unset');
      expect(item?.hasValue).toBe(false);
      expect(JSON.stringify(errorSpy.mock.calls)).toContain('settings.decrypt_failed');
      // 密文解不开时也不能把库里那串 v1:... 当成值回显出去。
      expect(JSON.stringify(body)).not.toContain(secret);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('键存在但值为 NULL 不可达：0009 的 value 列是 NOT NULL', async () => {
    await expect(
      env.DB.prepare(
        `INSERT INTO settings (key, value, is_secret, updated_at)
         VALUES ('RELAY_MODE', NULL, 0, ?)`,
      )
        .bind(Date.now())
        .run(),
    ).rejects.toThrow(/NOT NULL/);

    // 读路径仍按「不可用」兜底（usableDbValue 接受 null），但不依赖这个分支被触发。
    const body = await readJson<SettingsBody>(await getSettings(authedHeaders(admin)));
    const item = body.items.find((entry) => entry.key === 'RELAY_MODE');
    expect(item?.source).toBe(mutableEnv.RELAY_MODE ? 'env' : 'unset');
    expect(item?.hasValue).toBe(Boolean(mutableEnv.RELAY_MODE));
  });
});
