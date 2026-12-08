import { useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { Busy, ConfirmModal, DetailList, ErrorNote, Notice, PageHeader, Panel, StatTile } from '../components/ui';
import { IconRefresh } from '../components/icons';
import { api, describeError } from '../lib/api';
import { ADMIN_REFRESH_MS, fetchAccountDeviceTotal, fetchAdminMetrics, metricsNotice } from '../lib/admin';
import type { AdminMetrics, AdminMetricsResult } from '../lib/admin';
import { notify } from '../lib/notify';

export interface AdminPageModel {
  refreshing: boolean;
  metrics: AdminMetricsResult | null;
  deviceTotal: number | null;
}

interface CleanupResult {
  retentionDays: number;
  deleted: { audit: number; sessions: number; invites: number };
}

const countText = (value: number | null): string => value === null ? '—' : value.toLocaleString('zh-CN');

function backupText(metrics: AdminMetrics): string {
  if (metrics.backupLastSuccessAt !== null) {
    return new Date(metrics.backupLastSuccessAt).toLocaleString();
  }
  if (metrics.backupConfigured === false) return '未配置';
  return metrics.backupConfigured === true ? '暂无成功记录' : '—';
}

export function AdminPageView({ model, onRefresh }: { model: AdminPageModel; onRefresh: () => void }) {
  const metrics = model.metrics?.available ? model.metrics.metrics : null;
  const notice = metricsNotice(model.metrics);

  return (
    <>
      <PageHeader
        title="运维概览"
        actions={
          <Button variant="tertiary" onPress={onRefresh} isDisabled={model.refreshing}>
            <IconRefresh size={16} />
            {model.refreshing ? '刷新中…' : '刷新'}
          </Button>
        }
      />
      <Panel title={metrics ? `运行指标 · ${metrics.windowLabel}` : '运行指标'} bodyClassName="space-y-4 pt-4">
        {model.metrics === null ? <Busy label="正在读取运行指标" /> : null}
        {notice ? <Notice status={notice.tone} title={notice.title}>{notice.detail}</Notice> : null}
        {metrics ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <StatTile label="登录成功" value={countText(metrics.loginSuccess)} tone="success" />
              <StatTile label="登录失败" value={countText(metrics.loginFailed)} tone="warning" />
              <StatTile label="触发限流" value={countText(metrics.rateLimited)} />
              <StatTile label="新注册" value={countText(metrics.registrations)} />
              <StatTile label="邮箱已验证" value={countText(metrics.emailVerified)} />
              <StatTile
                label="在线设备"
                value={countText(metrics.devicesOnline)}
                tone="success"
                hint={metrics.devices === null ? undefined : `共 ${countText(metrics.devices)} 台`}
              />
            </div>
            <DetailList items={[
              { label: '账号总数', value: countText(metrics.accounts) },
              { label: '最近成功备份', value: backupText(metrics) },
              { label: '统计时间', value: metrics.generatedAt === null ? '—' : new Date(metrics.generatedAt).toLocaleString() },
              ...(model.deviceTotal === null ? [] : [{ label: '设备总数（含已吊销）', value: countText(model.deviceTotal) }]),
            ]} />
          </>
        ) : (
          model.deviceTotal === null ? null : <StatTile label="设备总数（含已吊销）" value={countText(model.deviceTotal)} />
        )}
      </Panel>
    </>
  );
}

function MaintenancePanel() {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [working, setWorking] = useState<'preview' | 'cleanup' | null>(null);
  const [result, setResult] = useState<{ counts: CleanupResult; preview: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clean = async (preview: boolean): Promise<void> => {
    setWorking(preview ? 'preview' : 'cleanup');
    setResult(null);
    setError(null);
    try {
      const counts = await api<CleanupResult>('/api/admin/cleanup', {
        method: 'POST',
        body: { dryRun: preview },
      });
      setResult({ counts, preview });
    } catch (err) {
      const message = describeError(err);
      setError(message);
      if (!preview) {
        notify.error(message);
        throw err;
      }
    } finally {
      setWorking(null);
    }
  };

  return (
    <Panel title="维护清理" className="mt-4" bodyClassName="space-y-3 pt-4">
      <div className="flex flex-wrap gap-2">
        <Button variant="tertiary" isDisabled={working !== null} onPress={() => void clean(true)}>
          {working === 'preview' ? '预览中…' : '预览清理'}
        </Button>
        <Button variant="danger-soft" isDisabled={working !== null} onPress={() => setConfirmOpen(true)}>
          清理过期记录
        </Button>
      </div>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {result ? (
        <Notice status={result.preview ? 'default' : 'success'} title={result.preview ? '预计删除' : '已清理'}>
          {`审计日志 ${result.counts.deleted.audit} 条、会话 ${result.counts.deleted.sessions} 条、邀请码 ${result.counts.deleted.invites} 条。审计日志保留 ${result.counts.retentionDays} 天。`}
        </Notice>
      ) : null}
      <ConfirmModal
        isOpen={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="清理过期记录？"
        description="超期的审计日志、会话记录和邀请码会被永久删除。"
        confirmText="确认清理"
        danger
        onConfirm={() => clean(false)}
      />
    </Panel>
  );
}

export default function AdminPage() {
  const [model, setModel] = useState<AdminPageModel>({ refreshing: true, metrics: null, deviceTotal: null });
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;

    const load = async (): Promise<void> => {
      if (pending) return;
      pending = true;
      setModel((previous) => ({ ...previous, refreshing: true }));
      const metrics = await fetchAdminMetrics(controller.signal).catch((err): AdminMetricsResult =>
        ({ available: false, reason: 'error', message: describeError(err) }),
      );
      if (controller.signal.aborted) return;
      const deviceTotal = metrics.available && metrics.metrics.devices !== null
        ? null
        : await fetchAccountDeviceTotal(controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      setModel({ refreshing: false, metrics, deviceTotal });
      pending = false;
    };

    void load();
    const timer = window.setInterval(() => void load(), ADMIN_REFRESH_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [reloadKey]);

  return (
    <div className="max-w-4xl">
      <AdminPageView model={model} onRefresh={() => setReloadKey((value) => value + 1)} />
      <MaintenancePanel />
    </div>
  );
}
