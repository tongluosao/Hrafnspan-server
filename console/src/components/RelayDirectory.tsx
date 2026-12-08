import { useCallback, useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { Busy, ErrorNote, Notice, Panel, StatusChip } from './ui';
import { describeError } from '../lib/api';
import {
  createAdminRelay,
  deleteRelay,
  fetchAdminRelays,
  fetchAdminUsers,
  replaceRelayGrants,
  setRelayEnabled,
  testRelay,
} from '../lib/relays';
import type { AdminRelayView, AdminUser } from '../lib/relays';

const FIELD =
  'w-full rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm text-white outline-none placeholder:text-white/30 focus:border-white/35';

interface Draft {
  name: string;
  url: string;
  addr: string;
  token: string;
  priority: string;
  region: string;
  visibility: 'global' | 'users';
  grantUserIds: string[];
}

const EMPTY: Draft = {
  name: '',
  url: '',
  addr: '',
  token: '',
  priority: '100',
  region: '',
  visibility: 'global',
  grantUserIds: [],
};

/** 管理员的中继目录：发布全局/按用户授权的中继，并停用、探测、删除。token 只在创建时提交，列表只显示已配置。 */
function UserChecklist({
  users,
  selected,
  loading,
  onToggle,
}: {
  users: AdminUser[];
  selected: string[];
  loading: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <div className="max-h-48 overflow-y-auto rounded-lg border border-white/10 bg-black/10">
      {loading ? (
        <p className="p-3 text-xs text-white/45">正在读取用户…</p>
      ) : users.length === 0 ? (
        <p className="p-3 text-xs text-white/45">没有匹配的用户。</p>
      ) : (
        users.map((user) => (
          <label
            key={user.id}
            className="flex cursor-pointer items-center gap-2 border-b border-white/5 px-3 py-2 text-xs text-white/75 last:border-b-0 hover:bg-white/5"
          >
            <input
              type="checkbox"
              className="size-4 accent-sky-400"
              checked={selected.includes(user.id)}
              onChange={() => onToggle(user.id)}
            />
            <span className="truncate">{user.email}</span>
          </label>
        ))
      )}
    </div>
  );
}

export function RelayDirectoryPanel() {
  const [relays, setRelays] = useState<AdminRelayView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [grantDrafts, setGrantDrafts] = useState<Record<string, string[]>>({});
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [userQuery, setUserQuery] = useState('');
  const [usersLoading, setUsersLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setRelays(await fetchAdminRelays());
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

  useEffect(() => {
    let active = true;
    setUsersLoading(true);
    fetchAdminUsers()
      .then((list) => {
        if (active) setUsers(list);
      })
      .catch((err) => {
        if (active) setError(describeError(err));
      })
      .finally(() => {
        if (active) setUsersLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const set = (
    key: 'name' | 'url' | 'addr' | 'token' | 'priority' | 'region' | 'visibility',
    value: string,
  ): void => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const toggleDraftUser = (id: string): void => {
    setDraft((current) => ({
      ...current,
      grantUserIds: current.grantUserIds.includes(id)
        ? current.grantUserIds.filter((item) => item !== id)
        : [...current.grantUserIds, id],
    }));
  };

  const visibleUsers = users.filter((user) => {
    const q = userQuery.trim().toLowerCase();
    return !q || user.email.toLowerCase().includes(q);
  });

  const create = async (): Promise<void> => {
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const priority = Number(draft.priority);
      await createAdminRelay({
        name: draft.name.trim(),
        addr: draft.addr.trim(),
        ...(draft.url.trim() ? { url: draft.url.trim() } : {}),
        ...(draft.token.trim() ? { token: draft.token.trim() } : {}),
        priority: Number.isFinite(priority) ? priority : 100,
        ...(draft.region.trim() ? { region: draft.region.trim() } : {}),
        visibility: draft.visibility,
        ...(draft.visibility === 'users'
          ? { grantUserIds: draft.grantUserIds }
          : { grantUserIds: [] }),
      });
      setDraft(EMPTY);
      setNotice('中继已添加');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setCreating(false);
    }
  };

  const toggle = async (relay: AdminRelayView): Promise<void> => {
    setBusyId(relay.id);
    setError(null);
    try {
      const updated = await setRelayEnabled(relay.id, !relay.enabled);
      setRelays((current) => current.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (relay: AdminRelayView): Promise<void> => {
    if (!window.confirm('删除中继「' + relay.name + '」？授权也会一起删除。')) return;
    setBusyId(relay.id);
    setError(null);
    try {
      await deleteRelay(relay.id);
      setRelays((current) => current.filter((item) => item.id !== relay.id));
      setNotice('中继已删除');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  const probe = async (relay: AdminRelayView): Promise<void> => {
    setBusyId(relay.id);
    setError(null);
    setNotice(null);
    try {
      const result = await testRelay(relay.id);
      setNotice(result.ok ? '中继 ' + result.addr + ' 可连通' : '中继 ' + result.addr + ' 连不上');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  const grantSelection = (relay: AdminRelayView): string[] =>
    grantDrafts[relay.id] ?? relay.grantUserIds;

  const toggleGrant = (relay: AdminRelayView, userId: string): void => {
    const current = grantSelection(relay);
    const next = current.includes(userId)
      ? current.filter((id) => id !== userId)
      : [...current, userId];
    setGrantDrafts((drafts) => ({ ...drafts, [relay.id]: next }));
  };

  const saveGrants = async (relay: AdminRelayView): Promise<void> => {
    setBusyId(relay.id);
    setError(null);
    setNotice(null);
    try {
      const grants = await replaceRelayGrants(relay.id, grantSelection(relay));
      setRelays((current) =>
        current.map((item) =>
          item.id === relay.id
            ? {
                ...item,
                grants,
                grantUserIds: grants.map((grant) => grant.id),
                grantEmails: grants.map((grant) => grant.email),
              }
            : item,
        ),
      );
      setGrantDrafts((drafts) => {
        const next = { ...drafts };
        delete next[relay.id];
        return next;
      });
      setNotice('授权已更新');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Panel
      title="中继目录"
      description="服务端按账号下发；管理员发布全局中继，或直接勾选可以使用它的用户。token 加密存库，列表不回明文。"
      bodyClassName="space-y-5 pt-4"
    >
      {loading ? <Busy label="正在读取中继目录…" /> : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {notice ? <Notice status="success" title={notice}>操作已完成。</Notice> : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs text-white/60">
          名称
          <input
            className={FIELD}
            value={draft.name}
            placeholder="华东中转"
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
            placeholder="留空表示中继不鉴权"
            onChange={(event) => set('token', event.target.value)}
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
        <label className="flex flex-col gap-1 text-xs text-white/60">
          可见性
          <select
            className={FIELD}
            value={draft.visibility}
            onChange={(event) => set('visibility', event.target.value)}
          >
            <option value="global">所有登录用户</option>
            <option value="users">仅指定用户</option>
          </select>
        </label>
        {draft.visibility === 'global' ? (
          <p className="text-xs leading-5 text-white/45 sm:col-span-2">
            全局中继：所有已登录账号都能在「连接诊断」里看到并使用。
          </p>
        ) : (
          <div className="flex flex-col gap-2 sm:col-span-2">
            <span className="text-xs text-white/60">
              选择可以使用它的用户（已选 {draft.grantUserIds.length} 人）
            </span>
            <input
              className={FIELD}
              value={userQuery}
              placeholder="搜索邮箱…"
              onChange={(event) => setUserQuery(event.target.value)}
            />
            <UserChecklist
              users={visibleUsers}
              selected={draft.grantUserIds}
              loading={usersLoading}
              onToggle={toggleDraftUser}
            />
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" isDisabled={creating || !draft.name.trim() || !draft.addr.trim()} onPress={() => void create()}>
          {creating ? '添加中…' : '添加中继'}
        </Button>
        <Button variant="tertiary" isDisabled={loading} onPress={() => void load()}>
          刷新
        </Button>
      </div>

      <div className="divide-y divide-white/10 rounded-lg border border-white/10">
        {relays.length === 0 && !loading ? (
          <p className="p-4 text-sm text-white/55">还没有中继。上面的表单添加第一条。</p>
        ) : null}
        {relays.map((relay) => (
          <div key={relay.id} className="flex flex-col gap-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-white">{relay.name}</span>
              <StatusChip tone={relay.enabled ? 'success' : 'default'}>
                {relay.enabled ? '启用' : '停用'}
              </StatusChip>
              <StatusChip tone={relay.visibility === 'global' ? 'accent' : 'default'}>
                {relay.visibility === 'global' ? '全局' : '指定用户'}
              </StatusChip>
              <span className="orm-mono text-xs text-white/55">{relay.addr}</span>
              <span className="text-xs text-white/40">优先级 {relay.priority}</span>
              {relay.region ? <span className="text-xs text-white/40">{relay.region}</span> : null}
              <span className="text-xs text-white/40">{relay.hasToken ? 'token 已配置' : '无 token'}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-white/55">
              <span>归属：{relay.ownerEmail ?? '无（全局/仅授权）'}</span>
              {relay.visibility === 'global' ? (
                <span>可见：所有用户</span>
              ) : relay.grants.length > 0 ? (
                <span>授权：{relay.grants.map((grant) => grant.email).join('、')}</span>
              ) : (
                <span>授权：还没有选择用户</span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="tertiary" isDisabled={busyId === relay.id} onPress={() => void probe(relay)}>
                测试连通
              </Button>
              <Button size="sm" variant="tertiary" isDisabled={busyId === relay.id} onPress={() => void toggle(relay)}>
                {relay.enabled ? '停用' : '启用'}
              </Button>
              <Button size="sm" variant="danger-soft" isDisabled={busyId === relay.id} onPress={() => void remove(relay)}>
                删除
              </Button>
            </div>
            {relay.visibility === 'users' ? (
              <details className="text-xs text-white/60">
                <summary className="w-fit cursor-pointer py-1">编辑可见用户</summary>
                <div className="mt-2 flex flex-col gap-2">
                  <UserChecklist
                    users={users}
                    selected={grantSelection(relay)}
                    loading={usersLoading}
                    onToggle={(id) => toggleGrant(relay, id)}
                  />
                  <div>
                    <Button size="sm" variant="secondary" isDisabled={busyId === relay.id} onPress={() => void saveGrants(relay)}>
                      保存授权
                    </Button>
                  </div>
                </div>
              </details>
            ) : null}
          </div>
        ))}
      </div>
    </Panel>
  );
}
