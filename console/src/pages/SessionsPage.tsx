import { useCallback, useEffect, useState } from 'react';
import { Button, Table, Tooltip } from '@heroui/react';
import {
  Busy,
  ConfirmModal,
  EmptyHint,
  ErrorNote,
  PageHeader,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconRefresh } from '../components/icons';
import { api, describeError } from '../lib/api';
import { formatAbsolute, shortId } from '../lib/devices';
import {
  canKickSession,
  normalizeSessionState,
  sessionStateLabel,
  sessionStateTag,
  sessionWindowSeconds,
} from '../lib/sessions';
import type { SessionView } from '../lib/sessions';
import { notify } from '../lib/notify';

interface SessionsResponse {
  ok: boolean;
  sessions: SessionView[];
}

const REFRESH_MS = 15_000;

function stateTone(state: SessionView['state']): 'default' | 'success' | 'warning' | 'accent' | 'danger' {
  const tag = sessionStateTag(state);
  if (tag === 'processing') return 'accent';
  if (tag === 'success') return 'success';
  if (tag === 'warning') return 'warning';
  return 'default';
}

export default function SessionsPage() {
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kickTarget, setKickTarget] = useState<SessionView | null>(null);

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true);
    try {
      const data = await api<SessionsResponse>('/api/sessions');
      setSessions(
        data.sessions.map((item) => ({ ...item, state: normalizeSessionState(item.state) })),
      );
      setError(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(true), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const kick = async (session: SessionView): Promise<void> => {
    try {
      await api(`/api/sessions/${session.id}/kick`, { method: 'POST', body: {} });
      notify.success('已提交断开请求');
      await load(true);
    } catch (err) {
      notify.error(describeError(err));
      void load(true);
      throw err;
    }
  };

  return (
    <div>
      <PageHeader
        title="会话"
        actions={
          <Button variant="secondary" onPress={() => void load()} isDisabled={loading}>
            <IconRefresh size={16} />
            {loading ? '刷新中…' : '刷新'}
          </Button>
        }
      />

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Panel bodyClassName="pt-4">
        {loading && sessions.length === 0 ? (
          <Busy label="正在读取会话" />
        ) : (
          <Table>
            <Table.ScrollContainer>
              <Table.Content aria-label="会话列表" className="min-w-[740px] table-fixed">
                <Table.Header>
                  <Table.Column isRowHeader className="w-[150px]">
                    会话
                  </Table.Column>
                  <Table.Column className="w-[100px]">状态</Table.Column>
                  <Table.Column className="w-[140px]">发起设备</Table.Column>
                  <Table.Column className="w-[140px]">目标设备</Table.Column>
                  <Table.Column className="w-[190px]">创建时间</Table.Column>
                  <Table.Column className="w-[100px]">操作</Table.Column>
                </Table.Header>
                <Table.Body
                  renderEmptyState={() => (
                    <EmptyHint title="还没有会话" />
                  )}
                >
                  {sessions.map((session) => (
                    <Table.Row key={session.id} id={session.id}>
                      <Table.Cell>
                        <Tooltip delay={200}>
                          <span tabIndex={0} className="orm-mono text-[13px] text-white/75">
                            {shortId(session.id)}
                          </span>
                          <Tooltip.Content>
                            <span className="orm-mono">{session.id}</span>
                          </Tooltip.Content>
                        </Tooltip>
                      </Table.Cell>
                      <Table.Cell>
                        <StatusChip tone={stateTone(session.state)}>
                          {sessionStateLabel(session.state)}
                        </StatusChip>
                      </Table.Cell>
                      <Table.Cell>
                        <Tooltip delay={200}>
                          <span tabIndex={0} className="orm-mono text-[13px] text-white/70">
                            {shortId(session.initiatorDeviceId)}
                          </span>
                          <Tooltip.Content>
                            <span className="orm-mono">{session.initiatorDeviceId}</span>
                          </Tooltip.Content>
                        </Tooltip>
                      </Table.Cell>
                      <Table.Cell>
                        <Tooltip delay={200}>
                          <span tabIndex={0} className="orm-mono text-[13px] text-white/70">
                            {shortId(session.targetDeviceId)}
                          </span>
                          <Tooltip.Content>
                            <span className="orm-mono">{session.targetDeviceId}</span>
                          </Tooltip.Content>
                        </Tooltip>
                      </Table.Cell>
                      <Table.Cell>
                        <Tooltip delay={200}>
                          <span tabIndex={0} className="text-[13px] text-white/70">{formatAbsolute(session.createdAt)}</span>
                          <Tooltip.Content>应答窗口 {sessionWindowSeconds(session)} 秒</Tooltip.Content>
                        </Tooltip>
                      </Table.Cell>
                      <Table.Cell>
                        {canKickSession(session.state) ? <Button
                          size="sm"
                          variant="danger-soft"
                          className="min-h-10"
                          onPress={() => setKickTarget(session)}
                        >
                          断开
                        </Button> : null}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
        )}
      </Panel>

      <ConfirmModal
        isOpen={kickTarget !== null}
        onOpenChange={(open) => {
          if (!open) setKickTarget(null);
        }}
        title="强制断开这个会话？"
        description="向会话两端发送断开请求。"
        confirmText="断开"
        danger
        onConfirm={async () => {
          if (kickTarget) await kick(kickTarget);
        }}
      />
    </div>
  );
}
