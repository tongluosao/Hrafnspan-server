import type { RouteKey } from './router';
import { isAdminRole } from './roles';

export type MainRouteKey = Extract<RouteKey, 'devices' | 'sessions' | 'preferences'>;
type SettingsRouteKey = Exclude<RouteKey, MainRouteKey>;

export const MAIN_NAV_ITEMS: ReadonlyArray<{ key: MainRouteKey; label: string }> = [
  { key: 'devices', label: '设备' },
  { key: 'sessions', label: '会话' },
  { key: 'preferences', label: '设置' },
];

interface SettingsItem {
  readonly key: SettingsRouteKey;
  readonly label: string;
  readonly description: string;
}

interface SettingsGroup {
  readonly title: string;
  readonly adminOnly?: boolean;
  readonly items: readonly SettingsItem[];
}

const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  {
    title: '账号',
    items: [
      { key: 'security', label: '账号安全', description: '邮箱验证、两步验证与恢复码' },
      { key: 'audit', label: '审计日志', description: '查询账号和设备的活动记录' },
    ],
  },
  {
    title: '连接',
    items: [{ key: 'diagnostics', label: '连接诊断', description: '查看服务状态和中继' }],
  },
  {
    title: '管理',
    adminOnly: true,
    items: [
      { key: 'settings', label: '邮件与中继', description: '管理通知邮件和默认中继' },
      { key: 'invites', label: '邀请码', description: '管理注册邀请' },
      { key: 'admin', label: '运维概览', description: '全站指标与过期记录清理' },
    ],
  },
];

export function visibleSettingsGroups(role: string | null | undefined): readonly SettingsGroup[] {
  return SETTINGS_GROUPS.filter((group) => !group.adminOnly || isAdminRole(role));
}

export function mainRouteFor(route: RouteKey): MainRouteKey {
  return route === 'devices' || route === 'sessions' ? route : 'preferences';
}

export function restrictedSettingsItem(route: RouteKey, role: string | null | undefined): SettingsItem | undefined {
  if (isAdminRole(role)) return undefined;
  return SETTINGS_GROUPS.flatMap((group) => group.adminOnly ? group.items : []).find((item) => item.key === route);
}
