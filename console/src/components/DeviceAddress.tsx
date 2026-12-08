import { useState } from 'react';
import { Tooltip } from '@heroui/react';
import { deviceAddressSummary, endpointHost, formatAbsolute, formatAddressUpdate } from '../lib/devices';

/**
 * 设备「可拨地址」单元格：首地址 + 复制 + 展开全部 endpoints + 相对更新时间。
 * 地址由设备自己上报，NAT 后可能连不上；页面只负责展示，不发探测请求。
 */

export interface DeviceAddressProps {
  device: {
    addr?: unknown;
    endpoints?: unknown;
    addrUpdatedAt?: unknown;
  };
  /** 固定「现在」便于测试；默认 Date.now()。 */
  now?: number;
  onCopied?: (addr: string) => void;
  onCopyFailed?: (addr: string) => void;
}

export default function DeviceAddress({ device, now, onCopied, onCopyFailed }: DeviceAddressProps) {
  const [expanded, setExpanded] = useState(false);
  const summary = deviceAddressSummary(device);

  if (summary.empty || summary.primary === null) {
    return (
      <div>
        <span className="text-[13px] text-white/45">未上报</span>
      </div>
    );
  }

  const primary = summary.primary;

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(primary);
      onCopied?.(primary);
    } catch {
      onCopyFailed?.(primary);
    }
  };

  return (
    <div className="flex max-w-[320px] flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="orm-mono text-[13px] text-white/85" title={summary.updatedAt ? formatAbsolute(summary.updatedAt) : undefined}>{endpointHost(primary)}</span>
        <Tooltip delay={300}>
          <button
            type="button"
            onClick={() => void copy()}
            className="rounded-md px-2 py-1 text-[13px] text-[#9aa6ff] transition hover:bg-white/5 hover:text-white"
          >
            复制
          </button>
          <Tooltip.Content>复制连接地址</Tooltip.Content>
        </Tooltip>
      </div>
      {summary.endpoints.length > 0 ? (
        <>
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="w-fit rounded text-[13px] text-[#9aa6ff] transition hover:text-white"
          >
            {expanded ? '收起' : '连接详情'}
          </button>
          {expanded ? (
            <div className="flex flex-col gap-0.5">
              <span className="text-[13px] text-white/45">{formatAddressUpdate(summary.updatedAt, now)}</span>
              {summary.endpoints.map((endpoint) => (
                <span key={endpoint} className="orm-mono text-[13px] text-white/60">
                  {endpoint}
                </span>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
