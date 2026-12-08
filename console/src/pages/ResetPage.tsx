import { useState } from 'react';
import { Button, FieldError, Input, Label, TextField } from '@heroui/react';
import { AuthShell, ErrorNote } from '../components/ui';
import { describeError } from '../lib/api';
import { errorMessage } from '../lib/messages';
import { MIN_PASSWORD_LENGTH, resetPassword } from '../lib/password-reset';
import { notify } from '../lib/notify';

interface Props {
  /** 邮件链接里的 token；空串说明链接不完整。 */
  token: string;
}

/** #/reset?token=...：设置新密码。成功后服务端删光该账号所有会话；invalid_reset_token 不区分过期/已用/伪造。 */
export default function ResetPage({ token }: Props) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const backToLogin = (): void => {
    window.location.hash = '#/login';
  };

  const submit = async (): Promise<void> => {
    let invalid = false;
    if (password.length < MIN_PASSWORD_LENGTH) {
      setPasswordError(`密码至少 ${MIN_PASSWORD_LENGTH} 位`);
      invalid = true;
    }
    if (confirm !== password) {
      setConfirmError('两次输入的密码不一致');
      invalid = true;
    }
    if (invalid) return;
    setSubmitting(true);
    setError(null);
    try {
      await resetPassword(token, password);
      notify.success('密码已重置，请用新密码登录');
      // reset=1 只用于登录页提示一次；登录本身不依赖 hash。
      window.location.hash = '#/login?reset=1';
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (!token) {
    return (
      <AuthShell title="重置密码" description="这个重置链接不完整，缺少 token。">
        <ErrorNote>{errorMessage('invalid_reset_token')}</ErrorNote>
        <Button variant="primary" className="mt-4 w-full" onPress={backToLogin}>
          返回登录
        </Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="设置新密码"
      description="设置成功后该账号在所有设备上都会退出登录，需要重新登录。"
    >
      {error ? (
        <div className="mb-4">
          <ErrorNote>{error}</ErrorNote>
        </div>
      ) : null}

      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <TextField
          className="flex flex-col gap-1.5"
          isRequired
          isInvalid={passwordError !== null}
        >
          <Label className="text-xs text-white/55">新密码</Label>
          <Input
            type="password"
            autoComplete="new-password"
            placeholder={`至少 ${MIN_PASSWORD_LENGTH} 位`}
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (passwordError) setPasswordError(null);
              if (confirmError) setConfirmError(null);
            }}
            autoFocus
          />
          <FieldError>{passwordError}</FieldError>
        </TextField>

        <TextField
          className="flex flex-col gap-1.5"
          isRequired
          isInvalid={confirmError !== null}
        >
          <Label className="text-xs text-white/55">确认新密码</Label>
          <Input
            type="password"
            autoComplete="new-password"
            placeholder="再输入一次"
            value={confirm}
            onChange={(event) => {
              setConfirm(event.target.value);
              if (confirmError) setConfirmError(null);
            }}
          />
          <FieldError>{confirmError}</FieldError>
        </TextField>

        <Button type="submit" variant="primary" className="mt-1 w-full" isDisabled={submitting}>
          {submitting ? '提交中…' : '重置密码'}
        </Button>
      </form>

      <Button variant="ghost" className="mt-2 w-full" onPress={backToLogin}>
        返回登录
      </Button>
    </AuthShell>
  );
}
