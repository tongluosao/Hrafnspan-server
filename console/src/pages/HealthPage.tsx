import { useCallback, useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import {
  Busy,
  DetailList,
  ErrorNote,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconRefresh } from '../components/icons';
import { fetchHealth } from '../lib/health';
import type { HealthReport } from '../lib/health';

export default function HealthPanel() {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const result = await fetchHealth();
      setReport(result.report);
      setStatus(result.status);
      setError(result.error ?? null);
    } catch {
      setReport(null);
      setStatus(null);
      setError('无法读取服务状态，请重试。');
    } finally {
      setCheckedAt(new Date().toLocaleTimeString());
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const healthy = report?.ok === true && status === 200;
  return (
    <Panel
      title="服务健康"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {report || !loading ? (
            <StatusChip tone={healthy ? 'success' : 'danger'}>{healthy ? '正常' : '异常'}</StatusChip>
          ) : null}
          <Button variant="tertiary" isDisabled={loading} onPress={() => void load()}>
            <IconRefresh size={14} />
            {loading ? '检查中…' : '重新检查'}
          </Button>
        </div>
      }
      bodyClassName="space-y-3 pt-4"
    >
      {loading && !report ? <Busy label="正在检查服务端…" /> : null}

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      {report || status !== null ? (
        <details open={!healthy}>
          <summary className="w-fit cursor-pointer py-2 text-sm text-white/75">检查详情</summary>
          <DetailList
            items={[
              { label: '上次检查', value: checkedAt ?? '—' },
              { label: 'HTTP 状态码', value: status || '未连接' },
              { label: '服务版本', value: report?.version ?? '—' },
              { label: '数据库迁移', value: report?.d1Migration ?? '—' },
              { label: '中继配置', value: report?.relayOk === undefined ? '—' : report.relayOk ? '正常' : '需检查' },
              { label: '服务端时间', value: report?.now ?? '—' },
            ]}
          />
        </details>
      ) : null}
    </Panel>
  );
}
