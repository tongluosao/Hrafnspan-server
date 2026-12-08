import { useEffect, useState } from 'react';
import {
  Button,
  FieldError,
  Input,
  Label,
  Modal,
  TextField,
  useOverlayState,
} from '@heroui/react';
import {
  CopyButton,
  DetailList,
  ErrorNote,
  Notice,
  PageHeader,
  Panel,
  StatusChip,
} from '../components/ui';
import { IconShield } from '../components/icons';
import { ApiError, api, describeError } from '../lib/api';
import {
  fetchMe,
  resendVerificationEmail,
  verificationSendHint,
} from '../lib/email-verification';
import { notify } from '../lib/notify';
import { getSession, setSession } from '../lib/session';

interface TotpEnableResponse {
  ok: boolean;
  secret: string;
  otpauthUrl: string;
  recoveryCodes: string[];
}

type Phase = 'idle' | 'awaiting-code' | 'enabled';

export default function SecurityPage() {
  const [phase, setPhase] = useState<Phase>('idle');
  const [enabling, setEnabling] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [otpauthUrl, setOtpauthUrl] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [disableCode, setDisableCode] = useState('');
  const [disableCodeError, setDisableCodeError] = useState<string | null>(null);
  const [disableError, setDisableError] = useState<string | null>(null);

  // 邮箱验证（0012）：状态来自 GET /api/auth/me，页面打开时读一次；重发后刷新。
  const [email, setEmail] = useState<{
    address: string;
    verified: boolean;
    verifiedAt: number | null;
  } | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [resending, setResending] = useState(false);

  const loadEmailState = async (): Promise<void> => {
    try {
      const user = await fetchMe();
      setEmail({ address: user.email, verified: user.emailVerified, verifiedAt: user.emailVerifiedAt });
      setEmailError(null);
      // 顺手把内存登录态同步成服务端真相，顶部提示条才会消失。
      const current = getSession();
      if (current && current.emailVerified !== user.emailVerified) {
        setSession({ ...current, emailVerified: user.emailVerified });
      }
    } catch (err) {
      setEmailError(describeError(err));
    }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const user = await fetchMe();
        if (cancelled) return;
        setEmail({ address: user.email, verified: user.emailVerified, verifiedAt: user.emailVerifiedAt });
        const current = getSession();
        if (current && current.emailVerified !== user.emailVerified) {
          setSession({ ...current, emailVerified: user.emailVerified });
        }
      } catch (err) {
        if (!cancelled) setEmailError(describeError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const resend = async (): Promise<void> => {
    setResending(true);
    try {
      const result = await resendVerificationEmail();
      if (result.sent) notify.success('验证邮件已发送，请查收（24 小时内有效）');
      else notify.info(verificationSendHint(result.reason));
      await loadEmailState();
    } catch (err) {
      notify.error(describeError(err));
    } finally {
      setResending(false);
    }
  };

  const disableState = useOverlayState({
    isOpen: disableOpen,
    onOpenChange: (open) => {
      setDisableOpen(open);
      if (!open) {
        setPassword('');
        setDisableCode('');
        setPasswordError(null);
        setDisableCodeError(null);
        setDisableError(null);
      }
    },
  });

  const startEnable = async (): Promise<void> => {
    setEnabling(true);
    setError(null);
    try {
      const data = await api<TotpEnableResponse>('/api/auth/totp/enable', { method: 'POST', body: {} });
      setSecret(data.secret);
      setOtpauthUrl(data.otpauthUrl);
      setRecoveryCodes(data.recoveryCodes);
      setPhase('awaiting-code');
      notify.success('已生成密钥，扫码或手输后填入动态码完成启用');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'totp_already_enabled') {
        setPhase('enabled');
        notify.info('该账号已启用两步验证');
      } else {
        setError(describeError(err));
      }
    } finally {
      setEnabling(false);
    }
  };

  const verify = async (): Promise<void> => {
    const value = code.trim();
    if (!/^\d{6}$/.test(value)) {
      setCodeError('请输入 6 位数字动态码');
      return;
    }
    setVerifying(true);
    setError(null);
    setCodeError(null);
    try {
      await api('/api/auth/totp/verify', { method: 'POST', body: { code: value } });
      setPhase('enabled');
      setCode('');
      notify.success('两步验证已启用，下次登录需要填写动态码');
    } catch (err) {
      setError(describeError(err));
      setCodeError(describeError(err));
    } finally {
      setVerifying(false);
    }
  };

  const submitDisable = async (): Promise<void> => {
    let invalid = false;
    if (!password) {
      setPasswordError('请输入当前密码');
      invalid = true;
    }
    if (!/^\d{6}$/.test(disableCode.trim())) {
      setDisableCodeError('请输入 6 位数字动态码');
      invalid = true;
    }
    if (invalid) return;
    setDisabling(true);
    setDisableError(null);
    try {
      await api('/api/auth/totp/disable', {
        method: 'POST',
        body: { password, code: disableCode.trim() },
      });
      setPhase('idle');
      setSecret(null);
      setOtpauthUrl(null);
      setRecoveryCodes(null);
      setDisableOpen(false);
      setPassword('');
      setDisableCode('');
      notify.success('两步验证已关闭，之后登录只需要密码');
    } catch (err) {
      setDisableError(describeError(err));
      notify.error(describeError(err));
    } finally {
      setDisabling(false);
    }
  };

  const copyRecoveryCodes = async (): Promise<void> => {
    if (!recoveryCodes) return;
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'));
      notify.success('恢复码已复制');
    } catch {
      notify.warning('浏览器不允许写剪贴板，请手动抄写或点「下载 .txt」');
    }
  };

  const downloadRecoveryCodes = (): void => {
    if (!recoveryCodes) return;
    const lines = [
      'Hrafnspan 账号恢复码',
      `生成时间：${new Date().toISOString()}`,
      '每个码只能使用一次；恢复码登录会同时消耗一个码并替换掉全部剩余码。',
      '',
      ...recoveryCodes,
      '',
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'hrafnspan-recovery-codes.txt';
    anchor.rel = 'noopener';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const status =
    phase === 'enabled'
      ? { tone: 'success' as const, label: '已启用' }
      : phase === 'awaiting-code'
        ? { tone: 'warning' as const, label: '待校验' }
        : { tone: 'default' as const, label: '未启用' };

  return (
    <div>
      <PageHeader
        title="账号安全"
        actions={
          <span className="inline-flex items-center gap-1.5">
            <IconShield size={14} className="text-white/45" />
            <StatusChip tone={status.tone}>{status.label}</StatusChip>
          </span>
        }
      />

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Panel
        title="邮箱验证"
        className="mb-4"
        actions={
          <StatusChip tone={email === null ? 'default' : email.verified ? 'success' : 'warning'}>
            {email === null ? '读取中' : email.verified ? '已验证' : '未验证'}
          </StatusChip>
        }
      >
        {emailError ? <ErrorNote>{emailError}</ErrorNote> : null}
        {email === null ? (
          <p className="text-sm text-white/40">正在读取邮箱验证状态…</p>
        ) : email.verified ? (
          <DetailList
            items={[
              { label: '邮箱', value: email.address },
              {
                label: '验证时间',
                value: email.verifiedAt ? new Date(email.verifiedAt).toLocaleString() : '—',
              },
            ]}
          />
        ) : (
          <div className="flex flex-col gap-4">
            <p className="break-all text-sm text-white/80">{email.address}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" isDisabled={resending} onPress={() => void resend()}>
                {resending ? '发送中…' : '重新发送验证邮件'}
              </Button>
              <span className="text-sm text-white/65">链接 24 小时内有效，仅可使用一次。</span>
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title="两步验证"
        description="开启后，登录时需要输入 6 位动态码。"
        className="mb-4"
      >
        {phase === 'idle' ? (
          <Button variant="primary" isDisabled={enabling} onPress={() => void startEnable()}>
            {enabling ? '生成中…' : '启用两步验证'}
          </Button>
        ) : null}

        {phase === 'awaiting-code' ? (
          <div className="flex flex-col gap-4">
            <DetailList
              items={[
                {
                  label: '密钥（手动输入）',
                  value: (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="orm-mono break-all text-[13px] text-white/80">{secret ?? ''}</span>
                      <CopyButton text={secret ?? ''} label="复制密钥" />
                    </div>
                  ),
                },
                {
                  label: 'otpauth URL',
                  value: (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="orm-mono break-all text-[12px] text-white/60">
                        {otpauthUrl ?? ''}
                      </span>
                      <CopyButton text={otpauthUrl ?? ''} label="复制 URL" />
                    </div>
                  ),
                },
              ]}
            />

            <Notice status="warning" title="恢复码只显示这一次">
              共 10 个，每个只能用一次。校验通过后不要指望再看到它们。
            </Notice>

            <div>
              <div className="mb-2 flex flex-wrap gap-2">
                <Button size="sm" variant="tertiary" onPress={() => void copyRecoveryCodes()}>
                  复制恢复码
                </Button>
                <Button size="sm" variant="tertiary" onPress={downloadRecoveryCodes}>
                  下载 .txt
                </Button>
                <Button size="sm" variant="ghost" onPress={() => setRecoveryCodes(null)}>
                  已保存，隐藏
                </Button>
              </div>
              {recoveryCodes ? (
                <ul className="orm-recovery-grid orm-mono">
                  {recoveryCodes.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-white/35">
                  恢复码已在本页隐藏，未保存只能重新生成密钥。
                </p>
              )}
            </div>

            <div className="h-px bg-white/8" />

            <form
              noValidate
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void verify();
              }}
            >
              <TextField
                className="flex w-[180px] flex-col gap-1.5"
                isRequired
                isInvalid={codeError !== null}
                value={code}
                onChange={(value) => {
                  setCode(value);
                  if (codeError) setCodeError(null);
                }}
              >
                <Label className="text-xs font-medium text-white/55">动态码</Label>
                <Input placeholder="6 位数字" maxLength={6} inputMode="numeric" autoFocus />
                <FieldError>{codeError}</FieldError>
              </TextField>
              <Button type="submit" variant="primary" isDisabled={verifying}>
                {verifying ? '校验中…' : '校验并启用'}
              </Button>
            </form>
          </div>
        ) : null}

        {phase === 'enabled' ? (
          <Button variant="danger-soft" onPress={() => setDisableOpen(true)}>
            关闭两步验证
          </Button>
        ) : null}
      </Panel>

      <Modal state={disableState}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="max-w-md">
              <Modal.Header>
                <Modal.Heading>关闭两步验证</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <p className="text-sm leading-relaxed text-white/55">
                  关闭后登录只需密码，恢复码同时失效。
                </p>
                {disableError ? (
                  <div className="mt-3">
                    <Notice status="danger">{disableError}</Notice>
                  </div>
                ) : null}
                <form
              noValidate
                  className="mt-4 flex flex-col gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitDisable();
                  }}
                >
                  <TextField
                    className="flex flex-col gap-1.5"
                    isRequired
                    isInvalid={passwordError !== null}
                    value={password}
                    onChange={(value) => {
                      setPassword(value);
                      if (passwordError) setPasswordError(null);
                    }}
                  >
                    <Label className="text-xs font-medium text-white/55">当前密码</Label>
                    <Input type="password" autoComplete="current-password" />
                    <FieldError>{passwordError}</FieldError>
                  </TextField>
                  <TextField
                    className="flex flex-col gap-1.5"
                    isRequired
                    isInvalid={disableCodeError !== null}
                    value={disableCode}
                    onChange={(value) => {
                      setDisableCode(value);
                      if (disableCodeError) setDisableCodeError(null);
                    }}
                  >
                    <Label className="text-xs font-medium text-white/55">动态码</Label>
                    <Input placeholder="6 位数字" maxLength={6} inputMode="numeric" />
                    <FieldError>{disableCodeError}</FieldError>
                  </TextField>
                </form>
              </Modal.Body>
              <Modal.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={disableState.close} isDisabled={disabling}>
                  取消
                </Button>
                <Button variant="danger" isDisabled={disabling} onPress={() => void submitDisable()}>
                  {disabling ? '关闭中…' : '确认关闭'}
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </div>
  );
}
