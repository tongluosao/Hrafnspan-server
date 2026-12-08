import { useCallback, useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import {
  Busy,
  CopyButton,
  DetailList,
  ErrorNote,
  Notice,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconRefresh } from '../components/icons';
import { ApiError, api, describeError } from '../lib/api';
import {
  RELAY_TURN_DOC_PATH,
  formatRelayExpiry,
  maskCredential,
  relayMisconfiguredDetail,
  relayModeLabel,
  relayNeedsSetup,
  turnCopyText,
} from '../lib/relay';
import type { RelayMisconfiguredDetail, RelayView } from '../lib/relay';
import { MyRelaysPanel } from '../components/MyRelays';

/**
 * 中继页：只读展示服务端下发的默认中继配置。「生成临时凭据」就是再 GET 一次 /api/relay，
 * 服务端在 isolate 内缓存到到期前 1 分钟；页面默认脱敏凭据，复制时给完整值。
 */

function modeTone(mode: string | null): 'default' | 'accent' | 'warning' | 'danger' {
  switch ((mode ?? '').trim().toLowerCase()) {
    case 'off':
      return 'default';
    case 'vps':
      return 'accent';
    case 'turn':
      return 'warning';
    default:
      return 'danger';
  }
}

/** vps 档展示块（纯函数组件，SSR 可测）：两个地址原样展示、各自可复制，不做任何截断。 */
export function RelayVpsDetails({ relay }: { relay: { url: string; addr: string } }) {
  return (
    <div className="flex flex-col gap-4">
      <DetailList
        items={[
          {
            label: '中继地址（RELAY_URL）',
            value: <span className="orm-mono break-all text-[13px]">{relay.url}</span>,
          },
          {
            label: '转发地址（RELAY_ADDR）',
            value: <span className="orm-mono break-all text-[13px]">{relay.addr}</span>,
          },
        ]}
      />
      <div className="flex flex-wrap gap-2">
        <CopyButton text={relay.url} label="复制 URL" variant="tertiary" successText="中继地址已复制" />
        <CopyButton text={relay.addr} label="复制 ADDR" variant="tertiary" successText="转发地址已复制" />
      </div>
    </div>
  );
}

export default function RelayPanel() {
  const [view, setView] = useState<RelayView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 错误码决定「未配置引导」还是普通报错：只按文案分支会把上游 502 也当成没配置。
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // relay_misconfigured 的明细（缺哪些变量 / 哪些格式非法）：只说「没配好」等于让用户自己猜。
  const [setupDetail, setSetupDetail] = useState<RelayMisconfiguredDetail | null>(null);
  const [showCredential, setShowCredential] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const data = await api<RelayView>('/api/relay');
      // 成功才换新数据；失败保留上一份结果，避免一次 429/500 把已经到手的凭据从页面抹掉。
      setView(data);
      setError(null);
      setErrorCode(null);
      setSetupDetail(null);
      setShowCredential(false);
    } catch (err) {
      setError(describeError(err));
      setErrorCode(err instanceof ApiError ? err.code : null);
      setSetupDetail(err instanceof ApiError ? relayMisconfiguredDetail(err.body) : null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mode = view?.mode ?? null;
  // 一次都没读到时才显示「未知模式」；读失败时不能停在「读取中」的假状态。
  const modeLabel = view ? relayModeLabel(mode) : loading ? '读取中' : relayModeLabel(mode);
  const actionLabel = error ? '重试' : mode === 'turn' ? '生成临时凭据' : '刷新';
  const needsSetup = relayNeedsSetup(errorCode);

  return (
    <div className="flex flex-col gap-6">
    <Panel
      title="服务端中继"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {view || !loading ? <StatusChip tone={modeTone(mode)}>{modeLabel}</StatusChip> : null}
          <Button variant="tertiary" isDisabled={loading} onPress={() => void load()}>
            <IconRefresh size={14} />
            {loading ? '读取中…' : actionLabel}
          </Button>
        </div>
      }
      bodyClassName="pt-4"
    >
      {loading && !view ? <Busy label="正在读取中继配置…" /> : null}

      {loading && view ? <Busy label="正在刷新中继配置…" /> : null}

      {error && needsSetup ? (
        <div className="mb-4 flex flex-col gap-3">
          <Notice status="warning" title="中继还没有配置好">
            <div className="flex flex-col gap-1.5">
              {setupDetail && (setupDetail.missing.length > 0 || setupDetail.invalid.length > 0) ? (
                <span className="orm-mono text-[12px]">
                  {setupDetail.missing.length > 0 ? `缺失：${setupDetail.missing.join('、')}` : null}
                  {setupDetail.missing.length > 0 && setupDetail.invalid.length > 0 ? '；' : null}
                  {setupDetail.invalid.length > 0 ? `格式非法：${setupDetail.invalid.join('、')}` : null}
                </span>
              ) : null}
              {setupDetail?.hint ? (
                <span className="text-[12px] text-white/60">服务端提示：{setupDetail.hint}</span>
              ) : null}
              <span>
                <a
                  className="text-[#9aa6ff] underline-offset-2 hover:underline"
                  href={RELAY_TURN_DOC_PATH}
                  target="_blank"
                  rel="noreferrer"
                >
                  查看中继配置指南
                </a>
              </span>
            </div>
          </Notice>
        </div>
      ) : null}

      {error && !needsSetup ? (
        <div className="mb-4 flex flex-col gap-3">
          <ErrorNote>{error}</ErrorNote>
          {errorCode === 'turn_error' ? (
            <Notice status="danger" title="上游换取凭据失败">
              <a
                className="text-[#9aa6ff] underline-offset-2 hover:underline"
                href={RELAY_TURN_DOC_PATH}
                target="_blank"
                rel="noreferrer"
              >
                查看中继配置指南
              </a>
            </Notice>
          ) : null}
        </div>
      ) : null}

      {view?.mode === 'off' ? (
        <p className="text-sm text-white/70">设备将尝试直接连接。</p>
      ) : null}

      {view?.mode === 'vps' ? <RelayVpsDetails relay={view.relay} /> : null}

      {view?.mode === 'turn' ? (
        <div className="flex flex-col gap-4">
          <DetailList
            items={[
              {
                label: '中继地址（urls）',
                value: (
                  <pre className="orm-mono m-0 whitespace-pre-wrap break-all text-[13px]">
                    {view.iceServers.urls.join('\n')}
                  </pre>
                ),
              },
              {
                label: '用户名（username）',
                value: <span className="orm-mono break-all text-[13px]">{view.iceServers.username}</span>,
              },
              {
                label: '密码（credential）',
                value: (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="orm-mono break-all text-[13px]">
                      {showCredential
                        ? view.iceServers.credential
                        : maskCredential(view.iceServers.credential)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={showCredential ? '隐藏凭据密码' : '显示凭据密码'}
                      onPress={() => setShowCredential((current) => !current)}
                    >
                      {showCredential ? '隐藏' : '显示'}
                    </Button>
                  </div>
                ),
              },
              { label: '到期时间', value: formatRelayExpiry(view.expiresAt) },
            ]}
          />
          <div className="flex flex-wrap gap-2">
            <CopyButton
              text={view.iceServers.urls.join('\n')}
              label="复制地址"
              variant="tertiary"
              successText="中继地址已复制"
            />
            <CopyButton
              text={view.iceServers.username}
              label="复制用户名"
              variant="tertiary"
              successText="用户名已复制"
            />
            <CopyButton
              text={view.iceServers.credential}
              label="复制密码"
              variant="tertiary"
              successText="密码已复制"
            />
            <CopyButton
              text={turnCopyText(view)}
              label="复制全部"
              variant="secondary"
              successText="完整凭据已复制"
            />
          </div>
          <p className="text-sm text-white/65">请仅与受信任的人共享临时凭据。</p>
        </div>
      ) : null}

      {view && mode !== 'off' && mode !== 'vps' && mode !== 'turn' ? (
        <Notice status="danger" title={`服务端返回了无法识别的模式：${mode ?? '空'}`}>
          升级服务端或检查 RELAY_MODE 配置；本页不会把它当作「关闭」处理。
        </Notice>
      ) : null}
    </Panel>
    <MyRelaysPanel />
    </div>
  );
}
