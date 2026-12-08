import { useEffect, useState } from 'react';
import { Tooltip } from '@heroui/react';
import { pubkeyFingerprint } from '../lib/fingerprint';
import { notify } from '../lib/notify';

interface Props {
  pubkey: string;
}

/** 公钥指纹是异步算的（WebCrypto），算不出来就明确说「无法解析」，不要显示空。 */
export default function Fingerprint({ pubkey }: Props) {
  const [value, setValue] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    setValue(undefined);
    void pubkeyFingerprint(pubkey).then((fingerprint) => {
      if (!cancelled) setValue(fingerprint);
    });
    return () => {
      cancelled = true;
    };
  }, [pubkey]);

  if (value === undefined) {
    return <span className="orm-mono text-xs text-white/30">计算中…</span>;
  }
  if (value === null) {
    return <span className="orm-mono text-xs text-white/30">无法解析</span>;
  }

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      notify.success('指纹已复制');
    } catch {
      notify.warning('浏览器不允许写剪贴板，请手动选择文本复制');
    }
  };

  return (
    <div className="flex max-w-[220px] flex-wrap items-start gap-1">
      <Tooltip delay={200}>
        <span
          tabIndex={0}
          className="orm-mono cursor-help break-all rounded text-[11px] leading-5 text-white/70 outline-none focus-visible:ring-2 focus-visible:ring-[#6d7cff]/60"
        >
          {value}
        </span>
        <Tooltip.Content>
          <span className="orm-mono break-all">{pubkey}</span>
        </Tooltip.Content>
      </Tooltip>
      <button
        type="button"
        onClick={() => void copy()}
        className="rounded-md px-1.5 py-0.5 text-[11px] text-[#9aa6ff] transition hover:bg-white/5 hover:text-white"
      >
        复制
      </button>
    </div>
  );
}
