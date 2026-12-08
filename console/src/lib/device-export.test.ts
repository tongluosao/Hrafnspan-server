import { describe, expect, it } from 'vitest';
import {
  DEVICE_MAX_PAGES,
  DEVICE_PAGE_SIZE,
  accountDevicesPath,
  buildDeviceCsv,
  compareDeviceLists,
  deviceCsvFilename,
  deviceCsvRows,
  deviceStateLabel,
  fetchAllAccountDevices,
  normalizeFingerprint,
  parseDeviceListCsv,
  shortFingerprint,
} from './device-export';
import type { AccountDevice, AccountDevicesPage } from './device-export';
import { CSV_BOM, parseCsv } from './csv';

const FP_A = 'sha256:' + 'a'.repeat(64);
const FP_B = 'sha256:' + 'b'.repeat(64);
const FP_C = 'sha256:' + 'c'.repeat(64);
const FP_D = 'sha256:' + 'd'.repeat(64);

function makeDevice(overrides: Partial<AccountDevice> = {}): AccountDevice {
  return {
    id: 'dev-1',
    name: '工作机',
    pubkeyFingerprint: FP_A,
    createdAt: Date.UTC(2026, 10, 26, 3, 30),
    lastSeen: Date.UTC(2026, 10, 26, 4, 0),
    online: true,
    revoked: false,
    revokedAt: null,
    email: 'dev@hrafnspan.local',
    ...overrides,
  };
}

function pageOf(
  devices: AccountDevice[],
  page: number,
  hasMore: boolean,
  scope: 'self' | 'all' = 'self',
): AccountDevicesPage {
  return { ok: true, scope, devices, page, pageSize: DEVICE_PAGE_SIZE, total: 0, hasMore };
}

describe('accountDevicesPath', () => {
  it('固定 pageSize=200、includeRevoked 用 0/1，page 非法时回落 1', () => {
    expect(accountDevicesPath({ includeRevoked: true }, 1)).toBe(
      '/api/account/devices?page=1&pageSize=200&includeRevoked=1',
    );
    expect(accountDevicesPath({ includeRevoked: false }, 0, 999)).toBe(
      '/api/account/devices?page=1&pageSize=200&includeRevoked=0',
    );
  });

  it('管理员邮箱过滤 trim 后编码，空邮箱不传参数', () => {
    const path = accountDevicesPath({ includeRevoked: true, email: ' dev@hrafnspan.local ' }, 2);
    expect(path).toContain('email=dev%40hrafnspan.local');
    expect(accountDevicesPath({ includeRevoked: true, email: '   ' }, 1)).not.toContain('email=');
  });

  it('邮箱超过 100 字符时截断，避免服务端 400 invalid_email_filter', () => {
    const path = accountDevicesPath({ includeRevoked: true, email: 'a'.repeat(120) }, 1);
    const email = new URL(path, 'https://example.test').searchParams.get('email') ?? '';
    expect(email).toHaveLength(100);
  });
});

describe('fetchAllAccountDevices', () => {
  it('逐页拉到 hasMore=false，页数/条数/范围都对', async () => {
    const calls: string[] = [];
    const pages: AccountDevicesPage[] = [
      pageOf([makeDevice({ id: 'dev-1' }), makeDevice({ id: 'dev-2' })], 1, true, 'all'),
      pageOf([makeDevice({ id: 'dev-3' })], 2, true, 'all'),
      pageOf([makeDevice({ id: 'dev-4' })], 3, false, 'all'),
    ];
    const result = await fetchAllAccountDevices({ includeRevoked: false }, async (path) => {
      calls.push(path);
      return pages[Number(new URL(path, 'https://example.test').searchParams.get('page')) - 1];
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain('page=1');
    expect(calls[2]).toContain('page=3');
    expect(result.devices.map((device) => device.id)).toEqual(['dev-1', 'dev-2', 'dev-3', 'dev-4']);
    expect(result.pages).toBe(3);
    expect(result.scope).toBe('all');
    expect(result.truncated).toBe(false);
  });

  it('翻页期间重复出现的设备只保留一条', async () => {
    const pages: AccountDevicesPage[] = [
      pageOf([makeDevice({ id: 'dev-1' }), makeDevice({ id: 'dev-2' })], 1, true),
      pageOf([makeDevice({ id: 'dev-2' }), makeDevice({ id: 'dev-3' })], 2, false),
    ];
    const result = await fetchAllAccountDevices({ includeRevoked: true }, async (path) => {
      const page = Number(new URL(path, 'https://example.test').searchParams.get('page'));
      return pages[page - 1];
    });
    expect(result.devices.map((device) => device.id)).toEqual(['dev-1', 'dev-2', 'dev-3']);
  });

  it('服务端一直 hasMore 时最多请求 100 页并标记 truncated', async () => {
    let calls = 0;
    const result = await fetchAllAccountDevices({ includeRevoked: true }, async (path) => {
      calls += 1;
      const page = Number(new URL(path, 'https://example.test').searchParams.get('page'));
      return pageOf([makeDevice({ id: `dev-${page}` })], page, true);
    });

    expect(calls).toBe(DEVICE_MAX_PAGES);
    expect(result.pages).toBe(DEVICE_MAX_PAGES);
    expect(result.truncated).toBe(true);
    expect(result.devices).toHaveLength(DEVICE_MAX_PAGES);
  });
});

describe('CSV 导出', () => {
  it('自账号视角 5 列、无邮箱列，带 BOM 且逗号/引号/换行都转义', () => {
    const devices = [
      makeDevice({ name: '工作,机', email: 'dev@hrafnspan.local' }),
      makeDevice({ id: 'dev-2', name: '带"引号"', online: false, revoked: true, lastSeen: null }),
      makeDevice({ id: 'dev-3', name: '多行\n名称' }),
    ];
    const csv = buildDeviceCsv(devices, 'self');
    expect(csv.startsWith(CSV_BOM)).toBe(true);

    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(['名称', '指纹', '状态', '最后在线', '创建时间']);
    expect(rows[1][0]).toBe('工作,机');
    expect(rows[2][0]).toBe('带"引号"');
    expect(rows[2][2]).toBe('已吊销');
    expect(rows[2][3]).toBe('从未在线');
    expect(rows[3][0]).toBe('多行\n名称');
    expect(rows.every((row) => row.length === 5)).toBe(true);
  });

  it('管理员视角追加所有者邮箱列，缺邮箱时留空', () => {
    const rows = deviceCsvRows(
      [makeDevice({ email: 'a@hrafnspan.local' }), makeDevice({ id: 'dev-2', email: null })],
      'all',
    );
    expect(rows[0]).toEqual(['名称', '指纹', '状态', '最后在线', '创建时间', '所有者邮箱']);
    expect(rows[1][5]).toBe('a@hrafnspan.local');
    expect(rows[2][5]).toBe('');
  });

  it('状态文案：在线 / 离线 / 已吊销（已吊销优先）', () => {
    expect(deviceStateLabel({ online: true, revoked: false })).toBe('在线');
    expect(deviceStateLabel({ online: false, revoked: false })).toBe('离线');
    expect(deviceStateLabel({ online: false, revoked: true })).toBe('已吊销');
  });

  it('文件名 devices-YYYYMMDD-HHmm.csv 用本地时间', () => {
    expect(deviceCsvFilename(new Date(2026, 10, 28, 9, 5))).toBe('devices-20261128-0905.csv');
  });
});

describe('清单解析与比对', () => {
  const serverDevices = [
    makeDevice({ id: 'dev-1', name: '工作机', pubkeyFingerprint: FP_A }),
    makeDevice({ id: 'dev-2', name: '台式机', pubkeyFingerprint: FP_B }),
    makeDevice({ id: 'dev-3', name: '笔记本', pubkeyFingerprint: FP_C }),
  ];

  it('指纹模式：清单/账号双方差异分类正确，完全匹配计数', () => {
    const list = parseDeviceListCsv(`名称,指纹\r\n工作机,${FP_A}\r\n已丢失,${FP_D}\r\n`);
    const result = compareDeviceLists(list, serverDevices);
    expect(result.mode).toBe('fingerprint');
    expect(result.matchedCount).toBe(1);
    expect(result.missing.map((entry) => entry.key)).toEqual([FP_D]);
    expect(result.extra.map((device) => device.id)).toEqual(['dev-2', 'dev-3']);
    expect(result.listCount).toBe(2);
    expect(result.serverCount).toBe(3);
  });

  it('名称模式（无表头）：缺失 / 多余 / 匹配各自独立', () => {
    const list = parseDeviceListCsv('工作机\r\n台式机\r\n不存在的设备\r\n');
    const result = compareDeviceLists(list, serverDevices);
    expect(result.mode).toBe('name');
    expect(result.matchedCount).toBe(2);
    expect(result.missing.map((entry) => entry.name)).toEqual(['不存在的设备']);
    expect(result.extra.map((device) => device.name)).toEqual(['笔记本']);
  });

  it('清单内重复条目去重并计数，空行/无标识行计入 skipped', () => {
    const list = parseDeviceListCsv(
      `名称,指纹,备注\r\n工作机,${FP_A},生产\r\n工作机,${FP_A},重复\r\n,,只有备注\r\n`,
    );
    expect(list.entries).toHaveLength(1);
    expect(list.duplicates).toBe(1);
    expect(list.skipped).toBe(1);
    expect(list.rows).toBe(3);
  });

  it('表头只有指纹列时也认得，裸 hex 会补 sha256: 前缀', () => {
    const list = parseDeviceListCsv(`公钥指纹\r\n${'a'.repeat(64)}\r\n`);
    expect(list.mode).toBe('fingerprint');
    expect(list.entries[0].key).toBe(FP_A);
    expect(list.entries[0].name).toBeNull();
  });

  it('空 CSV 不抛错，返回零条目', () => {
    const list = parseDeviceListCsv('\r\n');
    expect(list.entries).toHaveLength(0);
    expect(compareDeviceLists(list, serverDevices).extra).toHaveLength(3);
    expect(compareDeviceLists(list, serverDevices).missing).toHaveLength(0);
  });
});

describe('CSV 导出：公式注入中和', () => {
  it('设备名以 = + - @ 开头时导出单元格以单引号开头，再导入仍是原值', () => {
    const names = ['=1+1', '+cmd', '-2', '@SUM(A1:A2)'];
    const devices = names.map((name, index) =>
      makeDevice({
        id: `dev-f${index}`,
        name,
        pubkeyFingerprint: [FP_A, FP_B, FP_C, FP_D][index],
      }),
    );

    const csv = buildDeviceCsv(devices, 'self');
    const lines = csv.replace(CSV_BOM, '').split('\r\n');
    expect(lines[0]).toBe('名称,指纹,状态,最后在线,创建时间');
    // 名称列是每行第一格；这些名称没有逗号/引号，按逗号直切即可。
    const firstCells = lines.slice(1, 1 + names.length).map((line) => line.split(',')[0]);
    expect(firstCells).toEqual(names.map((name) => `'${name}`));

    // 导入路径：parseCsv 去掉中和用的单引号，设备清单条目与原值逐条匹配。
    const list = parseDeviceListCsv(csv);
    expect(list.mode).toBe('fingerprint');
    expect(list.entries.map((entry) => entry.name)).toEqual(names);
    const result = compareDeviceLists(list, devices);
    expect(result.matchedCount).toBe(names.length);
    expect(result.missing).toHaveLength(0);
    expect(result.extra).toHaveLength(0);
  });

  it('普通设备名不加单引号，导入导出行为不回归', () => {
    const csv = buildDeviceCsv([makeDevice({ name: '工作机' })], 'self');
    expect(csv).toContain('\r\n工作机,');
    expect(parseDeviceListCsv(csv).entries[0].name).toBe('工作机');
  });
});

describe('指纹工具函数', () => {
  it('normalizeFingerprint 接受 sha256: 与裸 hex，统一小写', () => {
    expect(normalizeFingerprint(FP_A.toUpperCase())).toBe(FP_A);
    expect(normalizeFingerprint('a'.repeat(64))).toBe(FP_A);
    expect(normalizeFingerprint('sha256:xyz')).toBeNull();
  });

  it('shortFingerprint 保留头尾，短值原样返回', () => {
    expect(shortFingerprint(FP_A)).toBe('sha256:' + 'a'.repeat(10) + '…' + 'a'.repeat(6));
    expect(shortFingerprint('sha256:1234')).toBe('sha256:1234');
  });
});
