import { useCallback, useEffect, useRef, useState } from 'react';
import type { Key } from 'react';
import {
  Button,
  DateField,
  DateRangePicker,
  Input,
  Label,
  ListBox,
  Pagination,
  RangeCalendar,
  Select,
  Table,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
} from '@heroui/react';
import type { DateValue } from '@internationalized/date';
import { getLocalTimeZone, parseAbsoluteToLocal } from '@internationalized/date';
import {
  Busy,
  EmptyHint,
  ErrorNote,
  PageHeader,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconRefresh } from '../components/icons';
import { api, describeError } from '../lib/api';
import {
  AUDIT_ACTION_OPTIONS,
  AUDIT_DEFAULT_PAGE_SIZE,
  AUDIT_MAX_CSV_ROWS,
  AUDIT_PAGE_SIZES,
  auditActionLabel,
  auditActionTone,
  auditApiPath,
  downloadAuditCsv,
  formatAuditTime,
  formatAuditView,
  parseAuditView,
  DEFAULT_AUDIT_VIEW,
} from '../lib/audit';
import type { AuditEvent, AuditRange, AuditResponse, AuditScope, AuditView } from '../lib/audit';
import { getSession } from '../lib/session';
import { notify } from '../lib/notify';

type RangeChoice = 'all' | AuditRange;

const RANGE_OPTIONS: { label: string; value: RangeChoice }[] = [
  { label: '全部', value: 'all' },
  { label: '最近 1 小时', value: '1h' },
  { label: '最近 24 小时', value: '24h' },
  { label: '最近 7 天', value: '7d' },
  { label: '自定义', value: 'custom' },
];

const DAY_MS = 86_400_000;

function pageItems(current: number, total: number): (number | 'ellipsis')[] {
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const wanted = new Set([1, total, current - 1, current, current + 1]);
  const sorted = Array.from(wanted)
    .filter((page) => page >= 1 && page <= total)
    .sort((a, b) => a - b);
  const items: (number | 'ellipsis')[] = [];
  let previous = 0;
  for (const page of sorted) {
    if (previous > 0 && page - previous > 1) items.push('ellipsis');
    items.push(page);
    previous = page;
  }
  return items;
}

function toZoned(ms: number): DateValue {
  return parseAbsoluteToLocal(new Date(ms).toISOString());
}

function toMillis(value: DateValue): number {
  return value.toDate(getLocalTimeZone()).getTime();
}

/** 审计页：筛选 + 服务端分页 + CSV 导出。筛选状态只存在 URL hash query 里，刷新/分享/历史返回都能复现。 */
export default function AuditPage() {
  const isAdmin = getSession()?.role === 'admin';
  const [view, setView] = useState<AuditView>(() => parseAuditView(window.location.hash));
  const [emailDraft, setEmailDraft] = useState(view.email);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [scope, setScope] = useState<AuditScope>(isAdmin ? 'all' : 'self');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  // 快速连点筛选时可能有多个请求在飞：只让最后一次落状态，避免旧结果覆盖新结果。
  const requestSeq = useRef(0);

  const load = useCallback(async (target: AuditView): Promise<void> => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const data = await api<AuditResponse>(auditApiPath(target));
      if (seq !== requestSeq.current) return;
      setEvents(data.events);
      setTotal(data.total);
      setScope(data.scope);
      setError(null);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(describeError(err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  // view 的每一个字段变化都对应一次新查询；串行点：页码/筛选变化后只保留最后一次结果。
  const requestKey = [
    view.actions.join(','),
    view.range,
    view.from,
    view.to,
    view.email,
    view.page,
    view.pageSize,
  ].join('|');

  useEffect(() => {
    void load(view);
    // requestKey 已覆盖 view 的全部字段；直接依赖 view 会在每次渲染都重新请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, load]);

  // 手工改地址栏的 query 时同步状态（页面内改筛选走 replaceState，不会触发 hashchange）。
  useEffect(() => {
    const onHashChange = (): void => {
      if (!window.location.hash.startsWith('#/audit')) return;
      const next = parseAuditView(window.location.hash);
      setEmailDraft(next.email);
      setView(next);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const update = useCallback((next: AuditView): void => {
    // 先规范化再落 URL：页面状态与分享链接永远同源，非法值不会残留在地址栏。
    const normalized = parseAuditView(formatAuditView(next));
    window.history.replaceState(null, '', formatAuditView(normalized));
    setView(normalized);
  }, []);

  const totalPages = Math.max(1, Math.ceil(total / view.pageSize));

  // 删除筛选条件后当前页可能越界：自动回到最后一页，避免停在空白页。
  useEffect(() => {
    if (!loading && view.page > totalPages && totalPages >= 1) {
      update({ ...view, page: totalPages });
    }
  }, [loading, totalPages, view, update]);

  const exportCsv = async (): Promise<void> => {
    setExporting(true);
    try {
      const filename = await downloadAuditCsv(view);
      notify.success(`已导出 ${filename}（最多 ${AUDIT_MAX_CSV_ROWS} 行，按当前筛选）`);
    } catch (err) {
      notify.error(describeError(err));
    } finally {
      setExporting(false);
    }
  };

  const changeRange = (choice: RangeChoice): void => {
    if (choice === 'custom') {
      const now = Date.now();
      update({
        ...view,
        range: 'custom',
        from: view.from ?? now - DAY_MS,
        to: view.to ?? now,
        page: 1,
      });
      return;
    }
    update({
      ...view,
      range: choice === 'all' ? null : choice,
      from: null,
      to: null,
      page: 1,
    });
  };

  const changeActions = (keys: Key | Key[] | null): void => {
    const actions = Array.isArray(keys)
      ? keys.map(String)
      : keys === null
        ? []
        : [String(keys)];
    update({ ...view, actions, page: 1 });
  };

  const extraActionOptions = view.actions
    .filter((action) => !AUDIT_ACTION_OPTIONS.some((option) => option.value === action))
    .map((action) => ({ value: action, label: action }));
  const actionOptions = [...AUDIT_ACTION_OPTIONS, ...extraActionOptions];

  const rangeValue =
    view.range === 'custom' && view.from !== null && view.to !== null
      ? { start: toZoned(view.from), end: toZoned(view.to) }
      : null;

  const resetFilters = (): void => {
    setEmailDraft('');
    update({ ...DEFAULT_AUDIT_VIEW, pageSize: view.pageSize });
  };

  const columns = [
    { key: 'ts', label: '时间', width: 'w-[190px]' },
    ...(scope === 'all' ? [{ key: 'email', label: '用户', width: 'w-[220px]' }] : []),
    { key: 'action', label: '动作', width: 'w-[260px]' },
    { key: 'device', label: '设备（脱敏）', width: 'w-[200px]' },
  ];

  return (
    <div>
      <PageHeader
        title="审计日志"
        description={
          scope === 'all'
            ? '管理员默认查看全站审计，可按邮箱模糊定位到某个账号；筛选条件会写进地址栏，刷新或分享都能复现。'
            : '按时间倒序展示当前账号的操作（登录、两步验证、设备增删改）；筛选条件会写进地址栏，刷新或分享都能复现。'
        }
        actions={
          <>
            <Button variant="secondary" onPress={() => void exportCsv()} isDisabled={exporting}>
              {exporting ? '导出中…' : '导出 CSV'}
            </Button>
            <Button variant="tertiary" onPress={() => void load(view)} isDisabled={loading}>
              <IconRefresh size={16} />
              {loading ? '刷新中…' : '刷新'}
            </Button>
          </>
        }
      />

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Panel
        title="筛选"
        actions={
          <div className="flex items-center gap-2">
            <StatusChip tone={scope === 'all' ? 'accent' : 'default'}>
              {scope === 'all' ? '全站' : '本账号'}
            </StatusChip>
            <Button size="sm" variant="ghost" onPress={resetFilters}>
              重置
            </Button>
          </div>
        }
        className="mb-4"
      >
        <div className="flex flex-wrap items-start gap-3">
          <Select
            className="w-[260px]"
            placeholder="全部动作"
            selectionMode="multiple"
            value={view.actions}
            onChange={changeActions}
            onClear={() => update({ ...view, actions: [], page: 1 })}
          >
            <Label className="text-xs text-white/40">动作</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.ClearButton />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover className="max-h-[380px] overflow-y-auto">
              <ListBox style={{ maxHeight: 320, overflowY: 'auto' }}>
                {actionOptions.map((option) => (
                  <ListBox.Item key={option.value} id={option.value} textValue={option.label}>
                    {option.label}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-white/40">时间范围</span>
            <ToggleButtonGroup
              size="lg"
              isDetached
              className="flex flex-wrap gap-2"
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={new Set([view.range ?? 'all'])}
              onSelectionChange={(keys) => {
                const choice = Array.from(keys)[0];
                if (choice) changeRange(String(choice) as RangeChoice);
              }}
            >
              {RANGE_OPTIONS.map((option) => (
                <ToggleButton key={option.value} id={option.value}>
                  {option.label}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </div>

          {view.range === 'custom' ? (
            <DateRangePicker
              className="w-[460px] max-w-full"
              granularity="minute"
              hourCycle={24}
              hideTimeZone
              value={rangeValue}
              onChange={(next) => {
                if (!next) return;
                update({
                  ...view,
                  range: 'custom',
                  from: toMillis(next.start),
                  to: toMillis(next.end),
                  page: 1,
                });
              }}
            >
              <Label className="text-xs text-white/40">自定义时间</Label>
              <DateField.Group fullWidth className="[&_span]:text-[11px] sm:[&_span]:text-[13px]">
                <DateField.Input slot="start">
                  {(segment) => <DateField.Segment segment={segment} />}
                </DateField.Input>
                <DateRangePicker.RangeSeparator />
                <DateField.Input slot="end">
                  {(segment) => <DateField.Segment segment={segment} />}
                </DateField.Input>
                <DateField.Suffix>
                  <DateRangePicker.Trigger>
                    <DateRangePicker.TriggerIndicator />
                  </DateRangePicker.Trigger>
                </DateField.Suffix>
              </DateField.Group>
              <DateRangePicker.Popover>
                <RangeCalendar aria-label="自定义时间范围">
                  <RangeCalendar.Header>
                    <RangeCalendar.YearPickerTrigger>
                      <RangeCalendar.YearPickerTriggerHeading />
                      <RangeCalendar.YearPickerTriggerIndicator />
                    </RangeCalendar.YearPickerTrigger>
                    <RangeCalendar.NavButton slot="previous" />
                    <RangeCalendar.NavButton slot="next" />
                  </RangeCalendar.Header>
                  <RangeCalendar.Grid>
                    <RangeCalendar.GridHeader>
                      {(day) => <RangeCalendar.HeaderCell>{day}</RangeCalendar.HeaderCell>}
                    </RangeCalendar.GridHeader>
                    <RangeCalendar.GridBody>
                      {(date) => <RangeCalendar.Cell date={date} />}
                    </RangeCalendar.GridBody>
                  </RangeCalendar.Grid>
                </RangeCalendar>
              </DateRangePicker.Popover>
            </DateRangePicker>
          ) : null}

          {scope === 'all' ? (
            <form
              className="flex items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                update({ ...view, email: emailDraft.trim(), page: 1 });
              }}
            >
              <TextField className="flex w-[240px] flex-col gap-1.5" value={emailDraft} onChange={(value) => {
                setEmailDraft(value);
                if (value === '') update({ ...view, email: '', page: 1 });
              }}>
                <Label className="text-xs text-white/40">用户邮箱</Label>
                <Input placeholder="模糊匹配邮箱" maxLength={100} />
              </TextField>
              <Button type="submit" variant="tertiary">
                搜索
              </Button>
            </form>
          ) : null}
        </div>
      </Panel>

      <Panel
        title="记录"
        bodyClassName="pt-4"
      >
        {loading && events.length === 0 ? (
          <Busy label="正在读取审计记录" />
        ) : (
          <Table>
            <Table.ScrollContainer>
              <Table.Content aria-label="审计记录" className="min-w-[870px] table-fixed">
                <Table.Header>
                  {columns.map((column, index) => (
                    <Table.Column
                      key={column.key}
                      isRowHeader={index === 0}
                      className={column.width}
                    >
                      {column.label}
                    </Table.Column>
                  ))}
                </Table.Header>
                <Table.Body
                  renderEmptyState={() => (
                    <EmptyHint
                      title="没有符合条件的记录"
                      description="可以放宽筛选条件后再试。"
                    />
                  )}
                >
                  {events.map((event) => (
                    <Table.Row key={event.id} id={event.id}>
                      <Table.Cell>
                        <span className="orm-mono text-[12px] text-white/70">
                          {formatAuditTime(event.ts)}
                        </span>
                      </Table.Cell>
                      {scope === 'all' ? (
                        <Table.Cell>
                          <span className="text-[13px] text-white/70">{event.email ?? '—'}</span>
                        </Table.Cell>
                      ) : null}
                      <Table.Cell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusChip tone={auditActionTone(event.action)}>
                            {auditActionLabel(event.action)}
                          </StatusChip>
                          {auditActionLabel(event.action) === event.action ? null : (
                            <span className="orm-mono text-[11px] text-white/30">{event.action}</span>
                          )}
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        {event.deviceId ? (
                          <Tooltip delay={200}>
                            <span tabIndex={0} className="orm-mono text-[13px] text-white/70">
                              {event.deviceId}
                            </span>
                            <Tooltip.Content>服务端只返回设备 id 的前 8 位</Tooltip.Content>
                          </Tooltip>
                        ) : (
                          <span className="text-[13px] text-white/30">未关联设备</span>
                        )}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-white/40">
            <span>每页</span>
            <Select
              className="w-[140px]"
              value={String(view.pageSize)}
              onChange={(value) => {
                const size = Number(value);
                update({
                  ...view,
                  page: 1,
                  pageSize: (AUDIT_PAGE_SIZES as readonly number[]).includes(size)
                    ? size
                    : AUDIT_DEFAULT_PAGE_SIZE,
                });
              }}
            >
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  {AUDIT_PAGE_SIZES.map((size) => (
                    <ListBox.Item key={size} id={String(size)} textValue={`每页 ${size} 条`}>
                      {`每页 ${size} 条`}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
            <span>条</span>
          </div>

          <Pagination size="md">
            <Pagination.Summary>
              共 {total} 条 · 第 {view.page} / {totalPages} 页
            </Pagination.Summary>
            <Pagination.Content>
              <Pagination.Item>
                <Pagination.Previous
                  className="min-h-10 min-w-10"
                  isDisabled={view.page <= 1}
                  onPress={() => update({ ...view, page: Math.max(1, view.page - 1) })}
                >
                  上一页
                </Pagination.Previous>
              </Pagination.Item>
              {pageItems(view.page, totalPages).map((page, index) =>
                page === 'ellipsis' ? (
                  <Pagination.Item key={`ellipsis-${index}`}>
                    <Pagination.Ellipsis />
                  </Pagination.Item>
                ) : (
                  <Pagination.Item key={page}>
                    <Pagination.Link
                      className="min-h-10 min-w-10"
                      isActive={page === view.page}
                      onPress={() => update({ ...view, page })}
                    >
                      {page}
                    </Pagination.Link>
                  </Pagination.Item>
                ),
              )}
              <Pagination.Item>
                <Pagination.Next
                  className="min-h-10 min-w-10"
                  isDisabled={view.page >= totalPages}
                  onPress={() => update({ ...view, page: Math.min(totalPages, view.page + 1) })}
                >
                  下一页
                </Pagination.Next>
              </Pagination.Item>
            </Pagination.Content>
          </Pagination>
        </div>
      </Panel>
    </div>
  );
}
