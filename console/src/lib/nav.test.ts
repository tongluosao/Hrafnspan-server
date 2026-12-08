import { describe, expect, it } from 'vitest';
import { MAIN_NAV_ITEMS, mainRouteFor, restrictedSettingsItem, visibleSettingsGroups } from './nav';
import { ROUTE_KEYS } from './router';

describe('主导航与设置', () => {
  it('主导航只列出设备、会话和设置', () => {
    expect(MAIN_NAV_ITEMS.map(({ key }) => key)).toEqual(['devices', 'sessions', 'preferences']);
  });

  it('设置分组与主导航共同覆盖全部路由，每个路由只出现一次', () => {
    const routes = [
      ...MAIN_NAV_ITEMS.map(({ key }) => key),
      ...visibleSettingsGroups('admin').flatMap(({ items }) => items.map(({ key }) => key)),
    ];
    expect(routes.sort()).toEqual([...ROUTE_KEYS].sort());
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('管理员能访问账号、连接及管理分组', () => {
    expect(visibleSettingsGroups('admin').map(({ title }) => title)).toEqual(['账号', '连接', '管理']);
    expect(ROUTE_KEYS.every((route) => !restrictedSettingsItem(route, 'admin'))).toBe(true);
  });

  it.each(['user', undefined, null, 'Admin', 'admin '])('角色 %s 只看到开放设置，直达管理页也会被拦截', (role) => {
    const groups = visibleSettingsGroups(role);
    expect(groups.flatMap(({ items }) => items.map(({ key }) => key))).toEqual(['security', 'audit', 'diagnostics']);
    expect(ROUTE_KEYS.filter((route) => restrictedSettingsItem(route, role))).toEqual(['invites', 'settings', 'admin']);
  });

  it('设置的子页保持主导航设置项高亮', () => {
    expect(mainRouteFor('devices')).toBe('devices');
    expect(mainRouteFor('sessions')).toBe('sessions');
    expect(mainRouteFor('security')).toBe('preferences');
    expect(mainRouteFor('diagnostics')).toBe('preferences');
  });
});
