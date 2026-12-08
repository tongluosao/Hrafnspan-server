import { StatusChip } from './ui';
import { SOURCE_TAG, settingStatusHint, sourceSummary } from '../lib/settings';
import type { SettingItem } from '../lib/settings';

/**
 * 运行时配置项的状态行：生效来源 + 说明 + 数据库最后修改人/时间。
 * source 按「实际生效值」报，env 可能意味着库里有行但不可用；每个键都必须能看见这件事。
 */

export const SOURCE_TONE: Record<SettingItem['source'], 'success' | 'accent' | 'default'> = {
  db: 'success',
  env: 'accent',
  unset: 'default',
};

export function SettingStatus({
  item,
  defaultLabel,
}: {
  item: SettingItem | undefined;
  /** 未配置时运行时的默认值（EMAIL_PROVIDER / RELAY_MODE 为 off）。 */
  defaultLabel?: string;
}) {
  if (!item) {
    return <p className="text-[11px] text-white/30">服务端没有返回这一项</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px] leading-relaxed">
      <StatusChip tone={SOURCE_TONE[item.source]}>{SOURCE_TAG[item.source].text}</StatusChip>
      <span className="text-white/40">{settingStatusHint(item, defaultLabel)}</span>
      {item.source === 'db' && item.updatedAt ? (
        <span className="text-white/30">
          · {new Date(item.updatedAt).toLocaleString()} · {item.updatedBy ?? '—'}
        </span>
      ) : null}
    </div>
  );
}

/** 页面顶部的一行汇总：数据库 / 环境变量 / 未配置 各几项。 */
export function SourceSummaryLine({ items }: { items: SettingItem[] }) {
  return <p className="mb-4 text-xs text-white/40">{sourceSummary(items)}</p>;
}
