import { useState } from 'react';
import { Button, FieldError, Input, Label, TextField } from '@heroui/react';
import { AuthShell, ErrorNote, Notice } from '../components/ui';
import { describeError } from '../lib/api';
import { RESET_REQUEST_NOTICE, requestPasswordReset } from '../lib/password-reset';

/** #/forgot：输入邮箱申请重置。服务端对邮箱不存在/未配置/发信失败都返回 200，这里只显示固定文案。 */
export default function ForgotPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    const value = email.trim();
    if (!value) {
      setEmailError('请输入邮箱');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setEmailError('邮箱格式看起来不对');
      return;
    }
    setEmailError(null);
    setSubmitting(true);
    setError(null);
    try {
      await requestPasswordReset(value);
      setSent(true);
    } catch (err) {
      // 只有网络错误/畸形响应会走到这里（业务失败一律 200）。
      setError(describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title="忘记密码"
      description="输入注册邮箱，我们会发送一封包含重置链接的邮件。链接 30 分钟内有效，且只能使用一次。"
    >
      {error ? (
        <div className="mb-4">
          <ErrorNote>{error}</ErrorNote>
        </div>
      ) : null}
      {sent ? (
        <div className="mb-4">
          <Notice status="success" title="请求已提交">
            {RESET_REQUEST_NOTICE}
          </Notice>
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
          isInvalid={emailError !== null}
          isDisabled={sent}
        >
          <Label className="text-xs text-white/55">邮箱</Label>
          <Input
            type="email"
            autoComplete="username"
            placeholder="me@example.com"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (emailError) setEmailError(null);
            }}
            autoFocus
          />
          <FieldError>{emailError}</FieldError>
        </TextField>

        <Button type="submit" variant="primary" className="w-full" isDisabled={submitting || sent}>
          {submitting ? '发送中…' : sent ? '已发送' : '发送重置链接'}
        </Button>
      </form>

      <Button
        variant="ghost"
        className="mt-2 w-full"
        onPress={() => {
          window.location.hash = '#/login';
        }}
      >
        返回登录
      </Button>
    </AuthShell>
  );
}
