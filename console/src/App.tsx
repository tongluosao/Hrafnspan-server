import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@heroui/react';
import { Busy, ErrorNote } from './components/ui';
import ForgotPage from './pages/ForgotPage';
import LoginPage from './pages/LoginPage';
import ResetPage from './pages/ResetPage';
import VerifyEmailPage from './pages/VerifyEmailPage';
import GalleryPage from './pages/__GalleryPage';
import { usePublicRoute } from './lib/router';
import { getSession, setSession, subscribeSession } from './lib/session';
import { describeError } from './lib/api';
import { restoreSession } from './lib/restore-session';

const ConsoleShell = lazy(() => import('./components/ConsoleShell'));

/**
 * 页面启动时用 HttpOnly Cookie 恢复会话，完成前不闪现登录页。
 * 网络故障保留重试入口，只有服务端确认会话无效才要求重新登录。
 */
export default function App() {
  const session = useSyncExternalStore(subscribeSession, getSession, getSession);
  const route = usePublicRoute();
  const [restoring, setRestoring] = useState(() => getSession() === null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (getSession()) return;
    const controller = new AbortController();
    void restoreSession(controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      setSession(next);
      setRestoring(false);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setRestoreError(describeError(error));
      setRestoring(false);
    });
    return () => controller.abort();
  }, [attempt]);
  // 组件样板只在开发态开放，生产构建里这段会被摇掉。
  if (import.meta.env.DEV && window.location.hash.startsWith('#/__gallery')) {
    return <GalleryPage />;
  }
  if (!session) {
    if (route.kind === 'forgot') return <ForgotPage />;
    if (route.kind === 'reset') return <ResetPage token={route.token} />;
    if (route.kind === 'verify') return <VerifyEmailPage token={route.token} />;
    if (restoring) return <Busy label="正在恢复登录…" />;
    if (restoreError) return (
      <div className="mx-auto max-w-md px-5 py-16">
        <ErrorNote>暂时无法恢复登录：{restoreError}</ErrorNote>
        <Button onPress={() => {
          setRestoreError(null);
          setRestoring(true);
          setAttempt((value) => value + 1);
        }}>重试</Button>
      </div>
    );
    return <LoginPage />;
  }
  return (
    <Suspense fallback={<Busy label="正在打开控制台…" />}>
      <ConsoleShell session={session} />
    </Suspense>
  );
}
