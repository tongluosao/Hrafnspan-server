import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Label, Modal, TextField, Typography } from '@heroui/react';
import { ApiError, api, describeError } from '../lib/api';
import { notify } from '../lib/notify';
import {
  canRegister,
  fetchAuthConfig,
  needsInviteCode,
} from '../lib/registration';
import type { AuthConfig } from '../lib/registration';
import { setSession } from '../lib/session';
import { verificationSendHint } from '../lib/email-verification';
import type { VerificationSendReason } from '../lib/email-verification';
import { IconLogo } from '../components/icons';

interface LoginResponse {
  ok: boolean;
  session: { csrf: string; expiresAt: number };
  user: { id: string; email: string; role?: string; emailVerified?: boolean };
}

interface RegisterResponse {
  ok: boolean;
  user: { id: string; email: string; role?: string; emailVerified?: boolean };
  /** 验证邮件是否发出；EMAIL_PROVIDER=off 等情况下 sent:false + reason。 */
  verification?: { sent: boolean; reason?: VerificationSendReason };
}

interface RegistrationChallenge {
  challengeId: string;
  expiresInSeconds: number;
}

type View = 'login' | 'register';

export default function LoginPage() {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [view, setView] = useState<View>('login');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [totpRequired, setTotpRequired] = useState(false);
  const [totpError, setTotpError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [confirm, setConfirm] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [registrationChallenge, setRegistrationChallenge] = useState<RegistrationChallenge | null>(null);
  const [emailCode, setEmailCode] = useState('');
  const totpInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (totpError) totpInput.current?.focus();
  }, [totpError]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthConfig(controller.signal).then((next) => {
      setConfig(next);
      if (!canRegister(next.registration)) setView('login');
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!window.location.hash.includes('reset=1')) return;
    setNotice('密码已重置，请用新密码登录');
    window.history.replaceState(null, '', '#/login');
  }, []);

  const mode = config?.registration ?? 'closed';
  const showRegisterLink = config !== null && canRegister(mode);
  const verificationStep = view === 'register' && registrationChallenge !== null;
  const registrationNeedsCode = config?.emailVerificationRequired === true;

  const onLogin = async (code?: string): Promise<void> => {
    if (submitting) return;
    setSubmitting(true);
    if (code) setTotpError(null);
    else setError(null);
    try {
      const body: Record<string, unknown> = { email: email.trim(), password };
      if (code) body.totp = code;

      const data = await api<LoginResponse>('/api/auth/login', { method: 'POST', body });
      setSession({
        csrf: data.session.csrf,
        expiresAt: data.session.expiresAt,
        email: data.user.email,
        userId: data.user.id,
        role: data.user.role ?? 'user',
        // 旧服务端没有这个字段时当作已验证，避免误报「未验证」提示条。
        emailVerified: data.user.emailVerified ?? true,
      });
      notify.success('登录成功');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'totp_required') {
        setTotpRequired(true);
      } else if (code) {
        setTotpError(describeError(err));
        setTotp('');
      } else {
        setError(describeError(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const closeTotp = (): void => {
    if (submitting) return;
    setTotpRequired(false);
    setTotp('');
    setTotpError(null);
  };

  const clearRegistrationChallenge = (): void => {
    setRegistrationChallenge(null);
    setEmailCode('');
  };

  const sendRegistrationCode = async (): Promise<void> => {
    const code = inviteCode.trim();
    const result = await api<RegistrationChallenge>('/api/auth/register/email-code', {
      method: 'POST',
      body: { email: email.trim(), ...(code ? { inviteCode: code } : {}) },
    });
    setRegistrationChallenge(result);
    setEmailCode('');
  };

  const registrationError = (err: unknown): void => {
    if (err instanceof ApiError && err.code === 'registration_email_verification_disabled') {
      setConfig((current) => current && { ...current, emailVerificationRequired: false });
      clearRegistrationChallenge();
      setNotice('当前无需邮箱验证，可以直接创建账号。');
      return;
    }
    setError(describeError(err));
  };

  const resendRegistrationCode = async (): Promise<void> => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await sendRegistrationCode();
    } catch (err) {
      registrationError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const onRegister = async (): Promise<void> => {
    if (submitting || (verificationStep && emailCode.length !== 6)) return;
    if (password.length < 8) {
      setError('密码至少 8 位');
      return;
    }
    if (password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    if (needsInviteCode(mode) && !inviteCode.trim()) {
      setError('请输入管理员提供的邀请码');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (registrationNeedsCode && !registrationChallenge) {
        await sendRegistrationCode();
        return;
      }
      const body: Record<string, unknown> = { email: email.trim(), password };
      const code = inviteCode.trim();
      if (code) body.inviteCode = code;
      if (registrationChallenge) {
        body.emailChallengeId = registrationChallenge.challengeId;
        body.emailCode = emailCode;
      }

      const data = await api<RegisterResponse>('/api/auth/register', { method: 'POST', body });
      const base = data.user.role === 'admin' ? '管理员账号已创建，请登录' : '注册成功，请登录';
      if (data.user.emailVerified) {
        setNotice('邮箱已验证，账号已创建。请登录。');
      } else if (data.verification && !data.verification.sent) {
        // 注册本身成功，只是验证邮件没发出去；原因单独提示，不让用户以为注册失败。
        notify.success(base);
        notify.info(verificationSendHint(data.verification.reason));
      } else {
        notify.success(data.verification?.sent ? `${base}验证邮件已发送，请查收` : base);
      }
      setPassword('');
      setConfirm('');
      setInviteCode('');
      clearRegistrationChallenge();
      setView('login');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'registration_email_code_required' && !registrationChallenge) {
        setConfig((current) => current && { ...current, emailVerificationRequired: true });
        try {
          await sendRegistrationCode();
        } catch (sendError) {
          registrationError(sendError);
        }
      } else {
        registrationError(err);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="orm-app-bg flex min-h-full items-center justify-center px-4 py-10">
      <div className="orm-auth-card w-full max-w-[420px] p-6 sm:p-8">
        <header className="mb-7 flex items-center gap-3">
          <IconLogo size={44} className="shrink-0" />
          <Typography.Heading level={1} className="text-2xl font-semibold tracking-tight">
            {view === 'login' ? '登录 Hrafnspan' : verificationStep ? '验证邮箱' : '创建账号'}
          </Typography.Heading>
        </header>

        {error ? (
          <Alert status="danger" className="mb-5">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{error}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {notice ? (
          <Alert status="success" className="mb-5">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{notice}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}

        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void (view === 'login' ? onLogin() : onRegister());
          }}
        >
          {verificationStep ? (
            <>
              <p className="break-all text-sm text-white/75">
                验证码已发至 <strong>{email.trim()}</strong>，{Math.ceil(registrationChallenge.expiresInSeconds / 60)} 分钟内有效。
              </p>
              <TextField className="flex flex-col gap-1.5" isRequired>
                <Label className="text-sm font-medium text-white/80">邮箱验证码</Label>
                <Input
                  className="min-h-11 text-base tracking-widest"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={emailCode}
                  onChange={(event) => setEmailCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  autoFocus
                />
              </TextField>
            </>
          ) : (
            <>
              <TextField className="flex flex-col gap-1.5" isRequired>
                <Label className="text-sm font-medium text-white/80">邮箱</Label>
                <Input
                  className="min-h-11 text-base"
                  type="email"
                  autoComplete="username"
                  placeholder="me@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoFocus
                />
              </TextField>

              <TextField className="flex flex-col gap-1.5" isRequired>
                <Label className="text-sm font-medium text-white/80">密码</Label>
                <Input
                  className="min-h-11 text-base"
                  type="password"
                  autoComplete={view === 'login' ? 'current-password' : 'new-password'}
                  placeholder={view === 'login' ? '输入密码' : '至少 8 位'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </TextField>

              {view === 'login' ? (
                <a className="self-end text-sm text-[#aeb8ff] transition hover:text-white" href="#/forgot">
                  忘记密码？
                </a>
              ) : (
                <>
                  <TextField className="flex flex-col gap-1.5" isRequired>
                    <Label className="text-sm font-medium text-white/80">确认密码</Label>
                    <Input
                      type="password"
                      autoComplete="new-password"
                      placeholder="再输入一次"
                      value={confirm}
                      onChange={(event) => setConfirm(event.target.value)}
                    />
                  </TextField>
                  {needsInviteCode(mode) ? (
                    <TextField className="flex flex-col gap-1.5" isRequired>
                      <Label className="text-sm font-medium text-white/80">邀请码</Label>
                      <Input
                        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
                        value={inviteCode}
                        onChange={(event) => setInviteCode(event.target.value)}
                      />
                    </TextField>
                  ) : null}
                </>
              )}
            </>
          )}

          <Button
            type="submit"
            variant="primary"
            className="mt-2 min-h-11 w-full"
            isDisabled={submitting || !email.trim() || !password || (verificationStep && emailCode.length !== 6)}
          >
            {submitting ? '处理中…' : view === 'login' ? '登录' : !verificationStep && registrationNeedsCode ? '发送验证码' : '创建账号'}
          </Button>
          {verificationStep ? (
            <div className="flex flex-wrap justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                isDisabled={submitting}
                onPress={() => { clearRegistrationChallenge(); setError(null); }}
              >
                返回修改
              </Button>
              <Button type="button" variant="ghost" isDisabled={submitting} onPress={() => void resendRegistrationCode()}>
                重新发送
              </Button>
            </div>
          ) : null}
        </form>

        {!verificationStep && (view === 'register' || showRegisterLink) ? (
          <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-white/10 pt-5 text-sm">
            {view === 'login' ? (
              <button
                type="button"
                className="text-[#9aa6ff] transition hover:text-white"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setView('register');
                }}
              >
                {needsInviteCode(mode) ? '用邀请码注册' : '注册新账号'}
              </button>
            ) : (
              <button
                type="button"
                className="text-[#9aa6ff] transition hover:text-white"
                onClick={() => {
                  setError(null);
                  clearRegistrationChallenge();
                  setView('login');
                }}
              >
                返回登录
              </button>
            )}
          </div>
        ) : null}
      </div>
      <Modal isOpen={totpRequired} onOpenChange={(open) => { if (!open) closeTotp(); }}>
        <Modal.Backdrop isDismissable={false} isKeyboardDismissDisabled={submitting}>
          <Modal.Container>
            <Modal.Dialog className="max-w-[380px] border border-white/12 bg-[#151827]">
              <Modal.Header>
                <Modal.Heading>两步验证</Modal.Heading>
              </Modal.Header>
              <form
                className="contents"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (totp.length === 6) void onLogin(totp);
                }}
              >
                <Modal.Body>
                  <TextField className="flex flex-col gap-2" isRequired isInvalid={totpError !== null}>
                    <Label className="text-sm text-white/80">验证器中的 6 位动态码</Label>
                    <Input
                      ref={totpInput}
                      className="min-h-11 border border-white/15 text-base tracking-widest focus:border-[#8390ff]"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={totp}
                      onChange={(event) => {
                        setTotp(event.target.value.replace(/\D/g, '').slice(0, 6));
                        setTotpError(null);
                      }}
                      readOnly={submitting}
                      autoFocus
                    />
                  </TextField>
                  {totpError ? <p role="alert" className="text-sm text-red-300">{totpError}</p> : null}
                </Modal.Body>
                <Modal.Footer>
                  <Button variant="tertiary" onPress={closeTotp} isDisabled={submitting}>返回</Button>
                  <Button type="submit" variant="primary" isDisabled={submitting || totp.length !== 6}>
                    {submitting ? '验证中…' : '验证并登录'}
                  </Button>
                </Modal.Footer>
              </form>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </div>
  );
}
