import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  Button,
  FieldError,
  Input,
  Label,
  Modal,
  Switch,
  Table,
  TextField,
  Tooltip,
  useOverlayState,
} from '@heroui/react';
import DeviceAddress from '../components/DeviceAddress';
import Fingerprint from '../components/Fingerprint';
import {
  Busy,
  ConfirmModal,
  DetailList,
  EmptyHint,
  ErrorNote,
  FIELD_CLASS,
  LABEL_CLASS,
  Notice,
  PageHeader,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconRefresh } from '../components/icons';
import { api, describeError } from '../lib/api';
import {
  DEVICE_MAX_PAGES,
  DEVICE_MAX_ROWS,
  compareDeviceLists,
  downloadDeviceCsv,
  fetchAllAccountDevices,
  parseDeviceListCsv,
  shortFingerprint,
} from '../lib/device-export';
import type { AccountScope, DeviceCompareResult, DeviceListFilter } from '../lib/device-export';
import { formatAbsolute, formatLastSeen, deviceStatus } from '../lib/devices';
import type { DeviceView } from '../lib/devices';
import { notify } from '../lib/notify';
import { getSession } from '../lib/session';

interface DevicesResponse {
  ok: boolean;
  devices: DeviceView[];
}

interface DeviceResponse {
  ok: boolean;
  device: DeviceView;
}

const REFRESH_MS = 15_000;

type ConfirmAction = { kind: 'kick' | 'revoke'; device: DeviceView };

/** 比对结果里的名称列表：最多列 20 个，其余折成「等 N 台」。 */
function formatNames(names: readonly string[], limit = 20): string {
  if (names.length === 0) return '无';
  const head = names.slice(0, limit).join('、');
  return names.length > limit ? `${head} 等 ${names.length} 台` : head;
}

export default function DevicesPage() {
  const isAdmin = getSession()?.role === 'admin';
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<DeviceView | null>(null);
  const [renameName, setRenameName] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  // 账号设备表（/api/account/devices）只服务导入/导出：它有分页与全站视角，
  // 但没有拨号地址和整条公钥，所以上面的列表仍用 /api/devices。
  const [scope, setScope] = useState<AccountScope>(isAdmin ? 'all' : 'self');
  const [includeRevoked, setIncludeRevoked] = useState(true);
  const [emailDraft, setEmailDraft] = useState('');
  const [exporting, setExporting] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [compareResult, setCompareResult] = useState<DeviceCompareResult | null>(null);
  const [compareFile, setCompareFile] = useState<string | null>(null);
  const [compareTruncated, setCompareTruncated] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true);
    try {
      const data = await api<DevicesResponse>('/api/devices');
      setDevices(data.devices);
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

  const renameState = useOverlayState({
    isOpen: renameTarget !== null,
    onOpenChange: (open) => {
      if (!open) setRenameTarget(null);
    },
  });

  const openRename = (device: DeviceView): void => {
    setRenameName(device.name);
    setRenameError(null);
    setRenameTarget(device);
  };

  const submitRename = async (): Promise<void> => {
    if (!renameTarget) return;
    const name = renameName.trim();
    if (!name) {
      setRenameError('请输入设备名');
      return;
    }
    if (name.length > 64) {
      setRenameError('最多 64 个字符');
      return;
    }
    setRenaming(true);
    try {
      const data = await api<DeviceResponse>(`/api/devices/${renameTarget.id}`, {
        method: 'PATCH',
        body: { name },
      });
      setDevices((current) => current.map((item) => (item.id === data.device.id ? data.device : item)));
      notify.success('设备名已更新');
      setRenameTarget(null);
    } catch (err) {
      notify.error(describeError(err));
      setRenameError(describeError(err));
    } finally {
      setRenaming(false);
    }
  };

  const revoke = async (device: DeviceView): Promise<void> => {
    try {
      await api(`/api/devices/${device.id}`, { method: 'DELETE' });
      setDevices((current) => current.filter((item) => item.id !== device.id));
      notify.success(`已吊销「${device.name}」`);
    } catch (err) {
      notify.error(describeError(err));
      void load(true);
      throw err;
    }
  };

  const kick = async (device: DeviceView): Promise<void> => {
    try {
      const data = await api<{ ok: boolean; closed: number }>(`/api/devices/${device.id}/kick`, {
        method: 'POST',
        body: {},
      });
      notify.success(
        data.closed > 0 ? `已断开「${device.name}」的 ${data.closed} 条连接` : `「${device.name}」当前没有在线连接`,
      );
      void load(true);
    } catch (err) {
      notify.error(describeError(err));
      void load(true);
      throw err;
    }
  };

  const runConfirm = async (): Promise<void> => {
    if (!confirmAction) return;
    if (confirmAction.kind === 'kick') await kick(confirmAction.device);
    else await revoke(confirmAction.device);
  };

  // 非管理员不展示筛选控件：self 视角固定含已吊销设备（服务端默认），
  // 也不能传 email（普通账号传了会 403 admin_required）。
  const deviceFilter = (): DeviceListFilter => ({
    includeRevoked: scope === 'all' ? includeRevoked : true,
    email: scope === 'all' ? emailDraft.trim() : '',
  });

  const exportDevices = async (): Promise<void> => {
    setExporting(true);
    setTransferError(null);
    try {
      const summary = await downloadDeviceCsv(deviceFilter());
      setScope(summary.scope);
      if (summary.truncated) {
        notify.warning(
          `已导出 ${summary.filename}（${summary.count} 台）；已达 ${DEVICE_MAX_PAGES} 页上限，可能不完整`,
        );
      } else {
        notify.success(`已导出 ${summary.filename}（${summary.count} 台设备）`);
      }
    } catch (err) {
      setTransferError(describeError(err));
      notify.error(describeError(err));
    } finally {
      setExporting(false);
    }
  };

  /** 选本地 CSV → 与服务端设备表比对。纯只读：只发 GET，不写任何设备。 */
  const pickList = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    // 先清空，保证连续选同一个文件也能再次触发 change。
    event.target.value = '';
    if (!file) return;

    setComparing(true);
    setTransferError(null);
    try {
      const parsed = parseDeviceListCsv(await file.text());
      if (parsed.entries.length === 0) {
        setCompareResult(null);
        setCompareFile(null);
        setCompareTruncated(false);
        setTransferError('清单里没有可用的名称或指纹列。请选择含「名称」或「指纹」列的 CSV。');
        return;
      }
      const remote = await fetchAllAccountDevices(deviceFilter());
      setScope(remote.scope);
      setCompareResult(compareDeviceLists(parsed, remote.devices));
      setCompareFile(file.name);
      setCompareTruncated(remote.truncated);
      notify.success(`已比对 ${parsed.entries.length} 条清单记录`);
    } catch (err) {
      setCompareResult(null);
      setCompareFile(null);
      setTransferError(describeError(err));
      notify.error(describeError(err));
    } finally {
      setComparing(false);
    }
  };

  const missingNames =
    compareResult?.missing.map((entry) => entry.name ?? shortFingerprint(entry.key)) ?? [];
  const extraNames =
    compareResult?.extra.map((device) => device.name || shortFingerprint(device.pubkeyFingerprint)) ?? [];

  const deviceAddress = (device: DeviceView) => (
    <DeviceAddress
      device={device}
      onCopied={(addr) => notify.success(`已复制 ${addr}`)}
      onCopyFailed={() => notify.error('复制失败：浏览器不允许访问剪贴板')}
    />
  );

  const deviceActions = (device: DeviceView) => (
    <div className="flex flex-wrap gap-1">
      <Button size="sm" variant="tertiary" className="min-h-10" onPress={() => openRename(device)}>
        改名
      </Button>
      <Button
        size="sm"
        variant="secondary"
        className="min-h-10"
        isDisabled={!device.online}
        onPress={() => setConfirmAction({ kind: 'kick', device })}
      >
        断开
      </Button>
      <Button
        size="sm"
        variant="danger-soft"
        className="min-h-10"
        onPress={() => setConfirmAction({ kind: 'revoke', device })}
      >
        吊销
      </Button>
    </div>
  );

  return (
    <div>
      <PageHeader
        title="设备"
        actions={
          <Button variant="secondary" onPress={() => void load()} isDisabled={loading}>
            <IconRefresh size={16} />
            {loading ? '刷新中…' : '刷新'}
          </Button>
        }
      />

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Panel bodyClassName="pt-5">
        {loading && devices.length === 0 ? (
          <Busy label="正在读取设备" />
        ) : devices.length === 0 ? (
          <EmptyHint title="还没有设备" description="请先在客户端注册设备。" />
        ) : (
          <>
            <ul aria-label="设备列表" className="grid gap-3 sm:grid-cols-2 xl:hidden">
              {devices.map((device) => {
                const status = deviceStatus(device);
                return (
                  <li key={device.id} className="min-w-0 rounded-xl border border-white/10 p-3">
                    <div className="flex items-start justify-between gap-3">
                      <h2 className="min-w-0 break-all text-base font-semibold">{device.name}</h2>
                      <StatusChip tone={status.tag === 'success' ? 'success' : 'default'}>{status.text}</StatusChip>
                    </div>
                    <details className="my-2">
                      <summary className="min-h-9 cursor-pointer py-2 text-sm text-white/70">设备详情</summary>
                      <dl className="grid gap-3 pb-2 text-sm text-white/70">
                        <div><dt>可拨地址</dt><dd>{deviceAddress(device)}</dd></div>
                        <div><dt>公钥指纹</dt><dd><Fingerprint pubkey={device.pubkey} /></dd></div>
                        <div><dt>最后在线</dt><dd>{formatLastSeen(device.lastSeen)}</dd></div>
                        <div><dt>设备 ID</dt><dd className="orm-mono break-all">{device.id}</dd></div>
                      </dl>
                    </details>
                    {deviceActions(device)}
                  </li>
                );
              })}
            </ul>
            <div className="hidden xl:block">
              <Table>
                <Table.ScrollContainer>
                  <Table.Content aria-label="设备列表" className="min-w-[836px] table-fixed">
                    <Table.Header>
                      <Table.Column isRowHeader className="w-[150px]">
                        名称
                      </Table.Column>
                      <Table.Column className="w-[78px]">状态</Table.Column>
                      <Table.Column className="w-[165px]">可拨地址</Table.Column>
                      <Table.Column className="w-[155px]">公钥指纹</Table.Column>
                      <Table.Column className="w-[98px]">最后在线</Table.Column>
                      <Table.Column className="w-[190px]">操作</Table.Column>
                    </Table.Header>
                    <Table.Body>
                      {devices.map((device) => {
                        const status = deviceStatus(device);
                        const tone = status.tag === 'success' ? 'success' : 'default';
                        return (
                          <Table.Row key={device.id} id={device.id}>
                            <Table.Cell>
                              <span title={device.id} className="break-all text-sm font-medium text-white/85">{device.name}</span>
                            </Table.Cell>
                            <Table.Cell>
                              <StatusChip tone={tone}>{status.text}</StatusChip>
                            </Table.Cell>
                            <Table.Cell>
                              {deviceAddress(device)}
                            </Table.Cell>
                            <Table.Cell>
                              <Fingerprint pubkey={device.pubkey} />
                            </Table.Cell>
                            <Table.Cell>
                              <Tooltip delay={200}>
                                <span tabIndex={0} className="text-[13px] text-white/70">
                                  {formatLastSeen(device.lastSeen)}
                                </span>
                                <Tooltip.Content>
                                  {device.lastSeen
                                    ? formatAbsolute(device.lastSeen)
                                    : '从未建立过 WebSocket 连接'}
                                </Tooltip.Content>
                              </Tooltip>
                            </Table.Cell>
                            <Table.Cell>
                              {deviceActions(device)}
                            </Table.Cell>
                          </Table.Row>
                        );
                      })}
                    </Table.Body>
                  </Table.Content>
                </Table.ScrollContainer>
              </Table>
            </div>
          </>
        )}
      </Panel>

      <Panel
        title="设备清单"
        className="mt-4"
        bodyClassName="pt-4"
        actions={
          <StatusChip tone={scope === 'all' ? 'accent' : 'default'}>
            {scope === 'all' ? '全站' : '本账号'}
          </StatusChip>
        }
      >
        <div className="flex flex-wrap items-end gap-3">
          <Button
            variant="secondary"
            onPress={() => void exportDevices()}
            isDisabled={exporting || comparing}
          >
            {exporting ? '导出中…' : '导出 CSV'}
          </Button>
          <Button
            variant="tertiary"
            onPress={() => fileInput.current?.click()}
            isDisabled={exporting || comparing}
          >
            {comparing ? '比对中…' : '比对清单'}
          </Button>
          <input
            ref={fileInput}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => void pickList(event)}
          />

          {scope === 'all' ? (
            <>
              <Switch
                isSelected={includeRevoked}
                onChange={setIncludeRevoked}
                isDisabled={exporting || comparing}
              >
                <Switch.Content className="text-[13px] text-white/70">包含已吊销设备</Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch>
              <TextField
                className="flex w-[240px] flex-col gap-1.5"
                value={emailDraft}
                onChange={setEmailDraft}
              >
                <Label className={LABEL_CLASS}>所有者邮箱</Label>
                <Input placeholder="模糊匹配邮箱" maxLength={100} />
              </TextField>
            </>
          ) : null}
        </div>

        <p className="mt-3 text-sm text-white/65">比对清单需要 CSV 包含「名称」或「指纹」列。</p>

        {transferError ? (
          <div className="mt-3">
            <ErrorNote>{transferError}</ErrorNote>
          </div>
        ) : null}

        {comparing && !compareResult ? (
          <div className="mt-4">
            <Busy label="正在读取服务端设备并比对" />
          </div>
        ) : compareResult ? (
          <div className="mt-4 flex flex-col gap-3">
            <Notice status="accent" title="只比对，不修改">
              本次比对只读取服务端设备表与本地清单，不会新增、改名、断开或吊销任何设备。
            </Notice>
            {compareTruncated ? (
              <Notice status="warning" title="服务端设备超过比对上限">
                {`已达 ${DEVICE_MAX_PAGES} 页（${DEVICE_MAX_ROWS.toLocaleString('zh-CN')} 台）上限，本次只比较了前 ${compareResult.serverCount} 台，结果可能不完整。`}
              </Notice>
            ) : null}
            <DetailList
              items={[
                {
                  label: '来源文件',
                  value: <span className="orm-mono text-[12px]">{compareFile ?? '—'}</span>,
                },
                {
                  label: '比对依据',
                  value:
                    compareResult.mode === 'fingerprint'
                      ? '公钥指纹（精确匹配）'
                      : '设备名称（精确匹配）',
                },
                {
                  label: '清单条目',
                  value: (
                    <span>
                      {compareResult.listCount} 条
                      {compareResult.duplicates > 0
                        ? ` · 已去重 ${compareResult.duplicates} 条`
                        : ''}
                      {compareResult.skipped > 0
                        ? ` · 跳过 ${compareResult.skipped} 行（无名称/指纹）`
                        : ''}
                    </span>
                  ),
                },
                { label: '服务端设备', value: `${compareResult.serverCount} 台` },
                {
                  label: '完全匹配',
                  value: (
                    <StatusChip tone={compareResult.matchedCount > 0 ? 'success' : 'default'}>
                      {compareResult.matchedCount} 台
                    </StatusChip>
                  ),
                },
                {
                  label: `清单缺失（清单有、账号没有）· ${compareResult.missing.length}`,
                  value: (
                    <span
                      className={
                        compareResult.missing.length > 0 ? 'text-amber-200/80' : 'text-white/40'
                      }
                    >
                      {formatNames(missingNames)}
                    </span>
                  ),
                },
                {
                  label: `账号多余（账号有、清单没有）· ${compareResult.extra.length}`,
                  value: (
                    <span className={compareResult.extra.length > 0 ? 'text-white/80' : 'text-white/40'}>
                      {formatNames(extraNames)}
                    </span>
                  ),
                },
              ]}
            />
          </div>
        ) : null}
      </Panel>

      <Modal state={renameState}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="max-w-md">
              <Modal.Header>
                <Modal.Heading>重命名设备</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <TextField
                  className={FIELD_CLASS}
                  isRequired
                  isInvalid={renameError !== null}
                  value={renameName}
                  onChange={(value) => {
                    setRenameName(value);
                    if (renameError) setRenameError(null);
                  }}
                >
                  <Label className="text-xs font-medium text-white/55">设备名</Label>
                  <Input placeholder="例如：工作机" maxLength={64} autoFocus />
                  <FieldError>{renameError}</FieldError>
                </TextField>
              </Modal.Body>
              <Modal.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={renameState.close} isDisabled={renaming}>
                  取消
                </Button>
                <Button onPress={() => void submitRename()} isDisabled={renaming}>
                  {renaming ? '保存中…' : '保存'}
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>

      <ConfirmModal
        isOpen={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        title={confirmAction?.kind === 'revoke' ? '吊销这台设备？' : '强制断开这台设备？'}
        description={
          confirmAction?.kind === 'revoke'
            ? '从账号移除该设备，断开它的长连接，并撤销与该设备关联的登录。'
            : '服务端会关闭它当前的 WebSocket，客户端需要重新连接；不会吊销设备。'
        }
        confirmText={confirmAction?.kind === 'revoke' ? '吊销' : '断开'}
        danger
        onConfirm={runConfirm}
      />
    </div>
  );
}
