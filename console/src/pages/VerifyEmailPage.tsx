import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import { AuthShell, Busy, ErrorNote } from '../components/ui';
import { describeError } from '../lib/api';
import { errorMessage } from '../lib/messages';
import { verifyEmail } from '../lib/email-verification';

interface Props {
  /** 邮件链接里的 token；空串说明链接不完整。 */
  token: string;
}

type Phase = 'verifying' | 'done' | 'failed';

/**
 * #/verify?token=...：公开页，进页面自动提交一次 token；用 ref 挡住 StrictMode 的重复 effect。
 * 失败不区分过期/已用/伪造，与服务端一致。
 */
export default function VerifyEmailPage({ token }: Props) {
  const [phase, setPhase] = useState<Phase>(token ? 'verifying' : 'failed');
  const [error, setError] = useState<string | null>(
    token ? null : '这个验证链接不完整，缺少 token。请回到注册邮件重新点一次，或登录后在「账号安全」页重发。',
  );
  const started = useRef(false);

  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    let cancelled = false;
    void (async () => {
      try {
        await verifyEmail(token);
        if (!cancelled) setPhase('done');
      } catch (err) {
        if (!cancelled) {
          setError(describeError(err));
          setPhase('failed');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const backToLogin = (): void => {
    window.location.hash = '#/login';
  };

  if (phase === 'done') {
    return (
      <AuthShell title="邮箱已验证">
        <Button variant="primary" className="w-full" onPress={backToLogin}>
          去登录
        </Button>
      </AuthShell>
    );
  }

  if (phase === 'failed') {
    return (
      <AuthShell title="验证邮箱" description="验证链接只能使用一次，且 24 小时内有效。">
        <ErrorNote>{error ?? errorMessage('email_verification_invalid')}</ErrorNote>
        <p className="mb-4 text-sm leading-relaxed text-white/65">
          登录后可在「账号安全」重发验证邮件。
        </p>
        <Button variant="primary" className="w-full" onPress={backToLogin}>
          返回登录
        </Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="验证邮箱">
      <Busy label="正在验证…" />
    </AuthShell>
  );
}
