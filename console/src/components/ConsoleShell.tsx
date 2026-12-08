import { useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { api } from '../lib/api';
import { MAIN_NAV_ITEMS, mainRouteFor, restrictedSettingsItem } from '../lib/nav';
import type { MainRouteKey } from '../lib/nav';
import { routeHref, useHashRoute } from '../lib/router';
import type { RouteKey } from '../lib/router';
import { setSession } from '../lib/session';
import type { ConsoleSession } from '../lib/session';
import { notify } from '../lib/notify';
import AdminPage from '../pages/AdminPage';
import AuditPage from '../pages/AuditPage';
import DevicesPage from '../pages/DevicesPage';
import DiagnosticsPage from '../pages/DiagnosticsPage';
import InvitesPage from '../pages/InvitesPage';
import PreferencesPage from '../pages/PreferencesPage';
import SecurityPage from '../pages/SecurityPage';
import SettingsPage from '../pages/SettingsPage';
import SessionsPage from '../pages/SessionsPage';
import { IconChevron, IconDevices, IconLogo, IconLogout, IconSessions, IconSliders } from './icons';
import NoAccess from './NoAccess';

const NAV_ICONS = {
  devices: IconDevices,
  sessions: IconSessions,
  preferences: IconSliders,
} satisfies Record<MainRouteKey, typeof IconDevices>;

const PAGES: Record<Exclude<RouteKey, 'preferences'>, () => React.JSX.Element> = {
  devices: DevicesPage,
  sessions: SessionsPage,
  audit: AuditPage,
  security: SecurityPage,
  invites: InvitesPage,
  settings: SettingsPage,
  diagnostics: DiagnosticsPage,
  admin: AdminPage,
};

function MainNav({ route, className }: { route: RouteKey; className: string }) {
  const current = mainRouteFor(route);

  return (
    <nav aria-label="主导航" className={className}>
      {MAIN_NAV_ITEMS.map(({ key, label }) => {
        const active = current === key;
        const Icon = NAV_ICONS[key];
        return (
          <a
            key={key}
            href={routeHref(key)}
            aria-current={active ? (key === route ? 'page' : 'location') : undefined}
            className={
              'flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium transition md:flex-initial md:justify-start ' +
              (active
                ? 'bg-[#6d7cff]/15 text-white shadow-[inset_0_0_0_1px_rgba(109,124,255,0.28)]'
                : 'text-white/65 hover:bg-white/5 hover:text-white')
            }
          >
            <Icon size={17} className={active ? 'text-[#aeb8ff]' : ''} />
            {label}
          </a>
        );
      })}
    </nav>
  );
}

function Brand() {
  return (
    <span className="flex items-center gap-2.5 text-base font-semibold text-white">
      <IconLogo size={32} />
      Hrafnspan
    </span>
  );
}

export default function ConsoleShell({ session }: { session: ConsoleSession }) {
  const route = useHashRoute();
  const [loggingOut, setLoggingOut] = useState(false);
  const inSettings = mainRouteFor(route) === 'preferences';
  const restricted = restrictedSettingsItem(route, session.role);
  const Page = route === 'preferences' ? null : PAGES[route];
  const signOutLabel = loggingOut ? '退出中…' : '退出登录';

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route]);

  const onLogout = async (): Promise<void> => {
    setLoggingOut(true);
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
      notify.success('已退出登录');
    } catch (error) {
      console.warn('logout failed', error);
      notify.warning('已退出本地登录');
    } finally {
      setSession(null);
      setLoggingOut(false);
    }
  };

  return (
    <div className="orm-app-bg flex min-h-full">
      <aside className="orm-sidebar sticky top-0 hidden h-dvh w-52 shrink-0 flex-col md:flex">
        <div className="px-5 py-5"><Brand /></div>
        <MainNav route={route} className="flex flex-1 flex-col gap-1 px-3" />
        <div className="border-t border-white/8 p-3">
          <Button
            variant="ghost"
            className="w-full justify-start text-sm text-white/70"
            onPress={() => void onLogout()}
            isDisabled={loggingOut}
          >
            <IconLogout size={16} />
            {signOutLabel}
          </Button>
        </div>
      </aside>

      <div className="min-w-0 flex-1">
        <header className="orm-topbar sticky top-0 z-20 md:hidden">
          <div className="flex h-14 items-center justify-between gap-4 px-4">
            <Brand />
            <Button
              variant="ghost"
              aria-label={signOutLabel}
              onPress={() => void onLogout()}
              isDisabled={loggingOut}
            >
              <IconLogout size={17} />
            </Button>
          </div>
          <MainNav route={route} className="flex gap-1 px-3 pb-2" />
        </header>

        <main key={route} className="px-4 py-6 sm:px-6 lg:px-8">
          {inSettings && Page ? (
            <a
              href={routeHref('preferences')}
              className="mb-3 inline-flex min-h-10 items-center gap-1.5 rounded-lg pr-3 text-sm text-white/70 transition hover:text-white"
            >
              <IconChevron size={16} className="rotate-180" />
              返回设置
            </a>
          ) : null}
          {restricted ? (
            <NoAccess title={restricted.label} description={restricted.description} email={session.email} />
          ) : Page ? (
            <Page />
          ) : (
            <PreferencesPage session={session} />
          )}
        </main>
      </div>
    </div>
  );
}
