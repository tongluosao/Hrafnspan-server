import { useCallback, useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { Busy, ErrorNote, Notice, Panel, StatusChip } from './ui';
import { describeError } from '../lib/api';
import {
  createMyRelay,
  deleteMyRelay,
  fetchMyRelays,
  testMyRelay,
  updateMyRelay,
} from '../lib/relays';
import type { RelayInput, RelayView } from '../lib/relays';

const FIELD =
  'w-full rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm text-white outline-none placeholder:text-white/30 focus:border-white/35';

interface Draft {
  name: string;
  url: string;
  addr: string;
  token: string;
  priority: string;
  region: string;
  clearToken: boolean;
}

const EMPTY: Draft = {
  name: '',
  url: '',
  addr: '',
  token: '',
  priority: '100',
  region: '',
  clearToken: false,
};

function ownerLabel(owner: RelayView['owner']): string {
  switch (owner) {
    case 'global':
      return '全局';
    case 'granted':
      return '已授权';
    default:
      return '我的';
  }
}

function ownerTone(owner: RelayView['owner']): 'accent' | 'default' | 'success' {
  if (owner === 'global') return 'accent';
  if (owner === 'granted') return 'default';
  return 'success';
}

/** 普通用户的中继入口：查看账号下发的可用中继，并增删改自建中继；自建强制 owner=自己、visibility=users。 */
export function MyRelaysPanel() {
  const [relays, setRelays] = useState<RelayView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setRelays(await fetchMyRelays());
      setError(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const set = (key: keyof Draft, value: string | boolean): void => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const beginCreate = (): void => {
    setEditing(null);
    setDraft(EMPTY);
    setNotice(null);
  };

  const beginEdit = (relay: RelayView): void => {
    setEditing(relay.id);
    setDraft({
      name: relay.name,
      url: relay.url,
      addr: relay.addr,
      token: '',
      priority: String(relay.priority),
      region: relay.region ?? '',
      clearToken: false,
    });
    setNotice(null);
  };

  const save = async (): Promise<void> => {
    if (!draft.name.trim() || !draft.addr.trim()) {
      setError('名称和媒体地址不能为空');
      return;
    }
    const priority = Number(draft.priority);
    if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
      setError('优先级必须是 -1000 到 1000 的整数');
      return;
    }
    const input: RelayInput = {
      name: draft.name.trim(),
      addr: draft.addr.trim(),
      priority,
      ...(draft.url.trim() ? { url: draft.url.trim() } : {}),
      ...(draft.region.trim() ? { region: draft.region.trim() } : {}),
    };
    if (draft.clearToken) {
      input.token = null;
    } else if (draft.token.trim()) {
      input.token = draft.token.trim();
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (editing) {
        await updateMyRelay(editing, input);
        setNotice('中继已更新');
      } else {
        await createMyRelay(input);
        setNotice('中继已添加');
      }
      setEditing(null);
      setDraft(EMPTY);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (relay: RelayView): Promise<void> => {
    if (!window.confirm('删除中继「' + relay.name + '」？')) return;
    setBusyId(relay.id);
    setError(null);
    try {
      await deleteMyRelay(relay.id);
      setRelays((current) => current.filter((item) => item.id !== relay.id));
      if (editing === relay.id) {
        setEditing(null);
        setDraft(EMPTY);
      }
      setNotice('中继已删除');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  const probe = async (relay: RelayView): Promise<void> => {
    setBusyId(relay.id);
    setError(null);
    setNotice(null);
    try {
      const result = await testMyRelay(relay.id);
      setNotice(result.ok ? '中继 ' + result.addr + ' 可连通' : '中继 ' + result.addr + ' 连不上');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  const editingRelay = relays.find((relay) => relay.id === editing) ?? null;
  const formOpen = editing !== null || draft.name.length > 0 || draft.addr.length > 0;
  const groups: Array<{
    key: RelayView['owner'];
    title: string;
    hint: string;
    items: RelayView[];
  }> = [
    {
      key: 'global',
      title: '全局可用',
      hint: '管理员为所有账号发布，连不上直连时会自动兜底',
      items: relays.filter((relay) => relay.owner === 'global'),
    },
    {
      key: 'granted',
      title: '指定给你',
      hint: '管理员单独授权给你的线路',
      items: relays.filter((relay) => relay.owner === 'granted'),
    },
    {
      key: 'self',
      title: '我创建的',
      hint: '只对自己的账号生效，可随时修改或删除',
      items: relays.filter((relay) => relay.owner === 'self'),
    },
  ].filter((group) => group.items.length > 0) as Array<{
    key: RelayView['owner'];
    title: string;
    hint: string;
    items: RelayView[];
  }>;

  return (
    <Panel
      title="可用中继"
      description="按来源分组：全局、管理员单独授权、你自己创建。首次串流仍优先直连，断线时自动换到可用中继。"
      bodyClassName="space-y-5 pt-4"
      actions={
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="tertiary" isDisabled={loading} onPress={() => void load()}>
            刷新
          </Button>
          <Button size="sm" variant="secondary" onPress={beginCreate}>
            添加我的中继
          </Button>
        </div>
      }
    >
      {loading && relays.length === 0 ? <Busy label="正在读取中继…" /> : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {notice ? (
        <Notice status="success" title={notice}>
          操作已完成。
        </Notice>
      ) : null}

      {formOpen ? (
        <div className="space-y-3 rounded-lg border border-white/10 p-4">
          <p className="text-sm font-medium text-white">
            {editingRelay ? '编辑「' + editingRelay.name + '」' : '添加自己的中继'}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-white/60">
              名称
              <input
                className={FIELD}
                value={draft.name}
                placeholder="家里的中转"
                onChange={(event) => set('name', event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-white/60">
              媒体地址（host:port）
              <input
                className={FIELD}
                value={draft.addr}
                placeholder="203.0.113.7:9802"
                onChange={(event) => set('addr', event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-white/60">
              信令地址（可空，默认同媒体地址）
              <input
                className={FIELD}
                value={draft.url}
                placeholder="relay.example.com:9802"
                onChange={(event) => set('url', event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-white/60">
              token（可空，至少 16 字符）
              <input
                className={FIELD}
                type="password"
                value={draft.token}
                disabled={draft.clearToken}
                placeholder={editing ? '留空表示不修改' : '留空表示中继不鉴权'}
                onChange={(event) => {
                  set('clearToken', false);
                  set('token', event.target.value);
                }}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-white/60">
              优先级（大的先试）
              <input
                className={FIELD}
                inputMode="numeric"
                value={draft.priority}
                onChange={(event) => set('priority', event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-white/60">
              区域（可空）
              <input
                className={FIELD}
                value={draft.region}
                placeholder="ap-east"
                onChange={(event) => set('region', event.target.value)}
              />
            </label>
          </div>
          {editing ? (
            <label className="flex items-center gap-2 text-xs text-white/60">
              <input
                type="checkbox"
                checked={draft.clearToken}
                onChange={(event) => {
                  set('clearToken', event.target.checked);
                  if (event.target.checked) set('token', '');
                }}
              />
              清除已保存的 token（之后中继不再鉴权）
            </label>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              isDisabled={saving || !draft.name.trim() || !draft.addr.trim()}
              onPress={() => void save()}
            >
              {saving ? '保存中…' : editing ? '保存修改' : '添加中继'}
            </Button>
            <Button
              variant="tertiary"
              isDisabled={saving}
              onPress={() => {
                setEditing(null);
                setDraft(EMPTY);
              }}
            >
              取消
            </Button>
          </div>
        </div>
      ) : null}

      {!loading && relays.length === 0 ? (
        <div className="rounded-xl border border-dashed border-white/15 bg-white/[0.02] p-6 text-center">
          <p className="text-sm font-medium text-white/75">还没有可用的中继</p>
          <p className="mt-1 text-xs leading-5 text-white/45">
            管理员下发后会自动出现在这里；你也可以先添加一条自己的中继。
          </p>
        </div>
      ) : null}

      {groups.map((group) => (
        <section key={group.key} className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-medium text-white">{group.title}</h3>
              <span className="rounded-full bg-white/8 px-2 py-0.5 text-[11px] text-white/55">
                {group.items.length}
              </span>
            </div>
            <p className="text-xs text-white/40">{group.hint}</p>
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            {group.items.map((relay) => (
              <article
                key={relay.id}
                className="flex flex-col gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-4 transition-colors hover:border-white/20 hover:bg-white/[0.05]"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-white">{relay.name}</span>
                      <StatusChip tone={ownerTone(relay.owner)}>{ownerLabel(relay.owner)}</StatusChip>
                    </div>
                    <p className="orm-mono mt-1 truncate text-xs text-white/55">{relay.addr}</p>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-white/45">
                    <span
                      className={
                        'size-1.5 rounded-full ' +
                        (relay.hasToken ? 'bg-emerald-400' : 'bg-white/25')
                      }
                    />
                    {relay.hasToken ? '鉴权就绪' : '无 token'}
                  </span>
                </div>

                <div className="flex flex-wrap gap-3 text-[11px] text-white/40">
                  <span>优先级 {relay.priority}</span>
                  {relay.region ? <span>区域 {relay.region}</span> : null}
                  <span className="orm-mono truncate">{relay.url}</span>
                </div>

                {relay.owner === 'self' ? (
                  <div className="flex flex-wrap gap-2 border-t border-white/8 pt-3">
                    <Button size="sm" variant="tertiary" isDisabled={busyId === relay.id} onPress={() => void probe(relay)}>
                      测试连通
                    </Button>
                    <Button size="sm" variant="secondary" onPress={() => beginEdit(relay)}>
                      编辑
                    </Button>
                    <Button
                      size="sm"
                      variant="danger-soft"
                      isDisabled={busyId === relay.id}
                      onPress={() => void remove(relay)}
                    >
                      删除
                    </Button>
                  </div>
                ) : (
                  <p className="border-t border-white/8 pt-3 text-[11px] text-white/35">
                    由管理员维护，你只需要直接使用。
                  </p>
                )}
              </article>
            ))}
          </div>
        </section>
      ))}
    </Panel>
  );
}
