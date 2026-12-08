import { useCallback, useEffect, useState } from 'react';
import {
  Button,
  ListBox,
  Modal,
  Select,
  Table,
  Tooltip,
  useOverlayState,
} from '@heroui/react';
import {
  ConfirmModal,
  CopyButton,
  EmptyHint,
  ErrorNote,
  Notice,
  PageHeader,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconPlus, IconRefresh } from '../components/icons';
import { ApiError, api, describeError } from '../lib/api';
import { formatAbsolute, shortId } from '../lib/devices';
import {
  INVITE_TTL_OPTIONS,
  canRevokeInvite,
  formatInviteRemaining,
  inviteStatusLabel,
  inviteStatusTag,
  normalizeInviteStatus,
} from '../lib/invites';
import type { InviteView } from '../lib/invites';
import { notify } from '../lib/notify';
import { getSession } from '../lib/session';
import NoAccess from '../components/NoAccess';

interface InvitesResponse {
  ok: boolean;
  invites: InviteView[];
}

interface CreateInviteResponse {
  ok: boolean;
  invite: { id: string; code: string; createdAt: number; expiresAt: number };
}

export default function InvitesPage() {
  const [invites, setInvites] = useState<InviteView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 单独留错误码：admin_required 要换成「找管理员」的说明页，而不是普通红色错误条。
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<InviteView | null>(null);
  const [ttl, setTtl] = useState<number>(604_800);
  const [createdCode, setCreatedCode] = useState<string | null>(null);

  const createdState = useOverlayState({
    isOpen: createdCode !== null,
    onOpenChange: (open) => {
      if (!open) setCreatedCode(null);
    },
  });

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true);
    try {
      const data = await api<InvitesResponse>('/api/invites');
      setInvites(
        data.invites.map((item) => ({ ...item, status: normalizeInviteStatus(item.status) })),
      );
      setError(null);
      setErrorCode(null);
    } catch (err) {
      setError(describeError(err));
      setErrorCode(err instanceof ApiError ? err.code : null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async (): Promise<void> => {
    setCreating(true);
    try {
      const data = await api<CreateInviteResponse>('/api/invites', {
        method: 'POST',
        body: { expiresInSeconds: ttl },
      });
      setCreatedCode(data.invite.code);
      notify.success('邀请码已生成，明文只显示这一次');
      await load(true);
    } catch (err) {
      notify.error(describeError(err));
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (invite: InviteView): Promise<void> => {
    setRevokingId(invite.id);
    try {
      await api(`/api/invites/${invite.id}`, { method: 'DELETE' });
      notify.success('邀请码已撤销');
      await load(true);
    } catch (err) {
      notify.error(describeError(err));
      await load(true);
      throw err;
    } finally {
      setRevokingId(null);
    }
  };

  // 角色可能已过期：服务端 403 admin_required 时改为统一的无权限页，不再渲染空表与按钮。
  if (errorCode === 'admin_required') {
    return (
      <NoAccess
        title="邀请码"
        description="生成与撤销注册邀请码"
        email={getSession()?.email ?? null}
      />
    );
  }

  return (
    <div>
      <PageHeader
        title="邀请码"
        description="邀请码只显示一次，请生成后保存。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-xs text-white/40">有效期</span>
              <Select
                className="w-[150px] shrink-0"
                aria-label="邀请码有效期"
                value={String(ttl)}
                onChange={(key) => {
                  if (key) setTtl(Number(key));
                }}
              >
                    <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      {INVITE_TTL_OPTIONS.map((option) => (
                        <ListBox.Item
                          key={option.seconds}
                          id={String(option.seconds)}
                          textValue={option.label}
                        >
                          {option.label}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ))}
                    </ListBox>
                  </Select.Popover>
                </Select>
            </div>
            <Button variant="primary" isDisabled={creating} onPress={() => void create()}>
              <IconPlus size={15} />
              {creating ? '生成中…' : '生成邀请码'}
            </Button>
            <Button variant="tertiary" isDisabled={loading} onPress={() => void load()}>
              <IconRefresh size={14} />
              刷新
            </Button>
          </div>
        }
      />

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Panel
        title="邀请码列表"
        className="mb-4"
      >
        {loading ? (
          <div className="flex items-center gap-3 py-10 text-sm text-white/45">
            <span className="orm-spinner" aria-hidden />
            正在加载邀请码…
          </div>
        ) : (
          <Table>
            <Table.ScrollContainer>
              <Table.Content aria-label="邀请码列表" className="min-w-[880px] table-fixed">
                <Table.Header>
                  <Table.Column isRowHeader className="w-[140px]">
                    邀请码
                  </Table.Column>
                  <Table.Column className="w-[92px]">状态</Table.Column>
                  <Table.Column className="w-[175px]">创建时间</Table.Column>
                  <Table.Column className="w-[190px]">有效期</Table.Column>
                  <Table.Column className="w-[175px]">使用时间</Table.Column>
                  <Table.Column className="w-[108px]">操作</Table.Column>
                </Table.Header>
                <Table.Body
                  renderEmptyState={() => (
                    <EmptyHint
                      title="还没有邀请码"
                    />
                  )}
                >
                  {invites.map((invite) => (
                    <Table.Row key={invite.id} id={invite.id}>
                      <Table.Cell>
                        <Tooltip delay={200}>
                          <span className="orm-mono cursor-help text-[13px] text-white/75" tabIndex={0}>
                            {shortId(invite.id)}
                          </span>
                          <Tooltip.Content>明文只在生成时显示一次，这里只能看到编号</Tooltip.Content>
                        </Tooltip>
                      </Table.Cell>
                      <Table.Cell>
                        <StatusChip tone={inviteStatusTag(invite.status)}>
                          {inviteStatusLabel(invite.status)}
                        </StatusChip>
                      </Table.Cell>
                      <Table.Cell className="text-white/60">{formatAbsolute(invite.createdAt)}</Table.Cell>
                      <Table.Cell>
                        {invite.status === 'expired' ? (
                          <span className="text-white/45">
                            {formatAbsolute(invite.expiresAt)}（已过期）
                          </span>
                        ) : (
                          <Tooltip delay={200}>
                            <span className="cursor-help text-white/65" tabIndex={0}>
                              {formatInviteRemaining(invite.expiresAt)}
                            </span>
                            <Tooltip.Content>{formatAbsolute(invite.expiresAt)}</Tooltip.Content>
                          </Tooltip>
                        )}
                      </Table.Cell>
                      <Table.Cell className="text-white/55">
                        {invite.usedAt ? formatAbsolute(invite.usedAt) : '—'}
                      </Table.Cell>
                      <Table.Cell>
                        <Button
                          size="sm"
                          variant="danger-soft"
                          className="min-h-10"
                          isDisabled={!canRevokeInvite(invite.status) || revokingId === invite.id}
                          onPress={() => setRevokeTarget(invite)}
                        >
                          {revokingId === invite.id ? '撤销中…' : '撤销'}
                        </Button>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
        )}
      </Panel>

      <Modal state={createdState}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="max-w-md">
              <Modal.Header>
                <Modal.Heading>邀请码已生成</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <Notice status="warning" title="明文只显示这一次">
                  关闭后无法再次查看。请现在复制并发给需要注册的人。
                </Notice>
                <div className="mt-4 flex items-center gap-2">
                  <code className="orm-mono flex-1 break-all rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-[15px] text-white/85">
                    {createdCode ?? ''}
                  </code>
                  <CopyButton text={createdCode ?? ''} label="复制邀请码" />
                </div>
              </Modal.Body>
              <Modal.Footer className="flex justify-end">
                <Button variant="primary" onPress={createdState.close}>
                  我已保存
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>

      <ConfirmModal
        isOpen={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        title="撤销这张邀请码？"
        description="撤销后这个码不能再用；已经兑换的码不能撤销。"
        confirmText="撤销"
        danger
        onConfirm={async () => {
          if (revokeTarget) await revoke(revokeTarget);
          setRevokeTarget(null);
        }}
      />
    </div>
  );
}
