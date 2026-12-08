import { lazy, Suspense, useSyncExternalStore } from 'react';
import { Busy } from './components/ui';
import ForgotPage from './pages/ForgotPage';
import LoginPage from './pages/LoginPage';
import ResetPage from './pages/ResetPage';
import VerifyEmailPage from './pages/VerifyEmailPage';
import GalleryPage from './pages/__GalleryPage';
import { usePublicRoute } from './lib/router';
import { getSession, subscribeSession } from './lib/session';

const ConsoleShell = lazy(() => import('./components/ConsoleShell'));

/**
 * 顶层做两件事：有内存登录态就进控制台，没有就按 hash 选登录前的页面。
 * 刷新页面会回到登录页（CSRF 只在内存里，见 lib/session.ts）。
 */
export default function App() {
  const session = useSyncExternalStore(subscribeSession, getSession, getSession);
  const route = usePublicRoute();
  // 组件样板只在开发态开放，生产构建里这段会被摇掉。
  if (import.meta.env.DEV && window.location.hash.startsWith('#/__gallery')) {
    return <GalleryPage />;
  }
  if (!session) {
    if (route.kind === 'forgot') return <ForgotPage />;
    if (route.kind === 'reset') return <ResetPage token={route.token} />;
    if (route.kind === 'verify') return <VerifyEmailPage token={route.token} />;
    return <LoginPage />;
  }
  return (
    <Suspense fallback={<Busy label="正在打开控制台…" />}>
      <ConsoleShell session={session} />
    </Suspense>
  );
}
