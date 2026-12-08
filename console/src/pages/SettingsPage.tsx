import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button,
  FieldError,
  Input,
  Label,
  ListBox,
  NumberField,
  Select,
  Switch,
  TextField,
} from '@heroui/react';
import {
  Busy,
  ConfirmModal,
  ErrorNote,
  PageHeader,
  Panel,
  LABEL_CLASS,
} from '../components/ui';
import { ApiError, api, describeError } from '../lib/api';
import { RelayDirectoryPanel } from '../components/RelayDirectory';
import {
  SOURCE_DEFAULT_LABEL,
  clearSecretWarning,
  computeChanges,
  secretPlaceholderText,
  toDraft,
} from '../lib/settings';
import type { SettingsView } from '../lib/settings';
import { SettingStatus, SourceSummaryLine } from '../components/SettingStatus';
import { notify } from '../lib/notify';
import { getSession } from '../lib/session';
import NoAccess from '../components/NoAccess';

/**
 * 运行时配置（管理员）：保存后下一次请求生效。机密永远不回显（留空表示不改）；
 * 服务端没配 CONFIG_KEK 时不能保存机密，这里直接禁用并说明原因。
 */

const EMAIL_PROVIDER_OPTIONS = [
  { value: 'off', label: '关闭' },
  { value: 'resend', label: 'Resend' },
];

const RELAY_MODE_OPTIONS = [
  { value: 'off', label: '关闭' },
  { value: 'vps', label: '自建中继' },
  { value: 'turn', label: 'Cloudflare TURN' },
];

const EMAIL_FIELDS = ['EMAIL_FROM', 'RESET_BASE_URL', 'RESEND_API_KEY'];
const VPS_FIELDS = ['RELAY_URL', 'RELAY_ADDR'];
const TURN_FIELDS = ['TURN_KEY_ID', 'TURN_KEY_SECRET', 'TURN_TTL_SECONDS'];

type SecretKey = 'RESEND_API_KEY' | 'TURN_KEY_SECRET';

export default function SettingsPage() {
  const [view, setView] = useState<SettingsView | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testTo, setTestTo] = useState('');
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 错误码单独留：admin_required 要走「找管理员」的说明页，普通错误才显示重试。
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showResend, setShowResend] = useState(false);
  const [showTurnSecret, setShowTurnSecret] = useState(false);
  const [clearTarget, setClearTarget] = useState<SecretKey | null>(null);
  const [testEmailError, setTestEmailError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const data = await api<SettingsView>('/api/admin/settings');
      setView(data);
      setDraft(toDraft(data.items));
      setClearedSecrets(new Set());
      setError(null);
      setErrorCode(null);
      setFormErrors({});
      setSaved(false);
      setSaveError(null);
    } catch (err) {
      setError(describeError(err));
      setErrorCode(err instanceof ApiError ? err.code : null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const items = useMemo(() => new Map((view?.items ?? []).map((entry) => [entry.key, entry])), [view]);

  const setValue = (key: string, value: string): void => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setClearedSecrets((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setFormErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setSaveError(null);
    setSaved(false);
  };

  const clearSecret = (key: SecretKey): void => {
    setDraft((prev) => ({ ...prev, [key]: '' }));
    setClearedSecrets((prev) => new Set(prev).add(key));
    setFormErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setSaveError(null);
    setSaved(false);
  };

  const changedValues = useMemo(
    () => computeChanges(view?.items ?? [], draft, clearedSecrets),
    [view, draft, clearedSecrets],
  );
  const changedCount = Object.keys(changedValues).length;
  const emailProvider = draft.EMAIL_PROVIDER || 'off';
  const registrationVerification = draft.REGISTRATION_EMAIL_VERIFICATION === 'on';
  const registrationOpen = draft.ALLOW_REGISTRATION === 'on';
  const relayMode = draft.RELAY_MODE || 'off';
  const showSection = (keys: string[]) =>
    keys.some((key) => Object.hasOwn(changedValues, key) || Boolean(formErrors[key]));
  const showMailFields = showSection(EMAIL_FIELDS);
  const hasMailChanges = Object.hasOwn(changedValues, 'EMAIL_PROVIDER') || showMailFields;
  const canSendTest = items.get('EMAIL_PROVIDER')?.value === 'resend' && !hasMailChanges;

  const validate = (): Record<string, string> => {
    const next: Record<string, string> = {};
    const provider = draft.EMAIL_PROVIDER || 'off';
    if (provider === 'resend' && !(draft.EMAIL_FROM ?? '').trim()) {
      next.EMAIL_FROM = '使用 resend 时必须填发件人';
    }
    const base = (draft.RESET_BASE_URL ?? '').trim();
    if (base && !/^https?:\/\/[^\s]+$/i.test(base)) {
      next.RESET_BASE_URL = '请填完整的 http(s) 地址，例如 https://console.example.com';
    }
    const mode = draft.RELAY_MODE || 'off';
    if (mode === 'vps') {
      if (!(draft.RELAY_URL ?? '').trim()) next.RELAY_URL = 'vps 模式必须填信令地址';
      if (!(draft.RELAY_ADDR ?? '').trim()) next.RELAY_ADDR = 'vps 模式必须填媒体地址';
    }
    if (mode === 'turn') {
      if (!(draft.TURN_KEY_ID ?? '').trim()) next.TURN_KEY_ID = 'turn 模式必须填 TURN Key ID';
      const rawTtl = draft.TURN_TTL_SECONDS ?? '';
      if (rawTtl !== '') {
        const ttl = Number(rawTtl);
        if (!Number.isFinite(ttl) || ttl < 60 || ttl > 86_400) {
          next.TURN_TTL_SECONDS = '有效期需在 60–86400 秒之间';
        }
      }
    }
    return next;
  };

  const save = async (): Promise<void> => {
    const nextErrors = validate();
    setFormErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      notify.warning('请先修正表单里的错误');
      return;
    }
    if (changedCount === 0) {
      notify.info('没有改动');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const data = await api<SettingsView>('/api/admin/settings', {
        method: 'PUT',
        body: { values: changedValues },
      });
      setView(data);
      setDraft(toDraft(data.items));
      setClearedSecrets(new Set());
      setSaved(true);
    } catch (err) {
      const message = describeError(err);
      setSaveError(message);
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async (): Promise<void> => {
    if (!canSendTest || testing) return;
    const to = testTo.trim();
    if (!to) {
      setTestEmailError('先填一个收件地址');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      setTestEmailError('邮箱格式看起来不对');
      return;
    }
    setTestEmailError(null);
    setTesting(true);
    try {
      const result = await api<{ sent: boolean; reason?: string; detail?: string }>(
        '/api/admin/settings/test-email',
        { method: 'POST', body: { to } },
      );
      if (result.sent) notify.success('测试邮件已交给 Resend，请查收');
      else notify.error('没有发出去：' + (result.detail || result.reason || '未知原因'));
    } catch (err) {
      notify.error(describeError(err));
    } finally {
      setTesting(false);
    }
  };

  const secretPlaceholder = (key: string): string =>
    secretPlaceholderText(items.get(key), clearedSecrets.has(key));

  const secretDisabled = view ? !view.kekConfigured : true;

  const secretField = (
    key: SecretKey,
    label: string,
    placeholder: string,
    show: boolean,
    toggle: () => void,
  ) => (
    <TextField className="flex flex-col gap-1.5">
      <Label className={LABEL_CLASS}>{label}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="min-w-0 flex-1 basis-40"
          disabled={secretDisabled}
          type={show ? 'text' : 'password'}
          autoComplete="off"
          placeholder={placeholder}
          value={draft[key] ?? ''}
          onChange={(event) => setValue(key, event.target.value)}
        />
        <Button
          size="sm"
          variant="tertiary"
          isDisabled={secretDisabled}
          aria-label={show ? `隐藏${label}` : `显示${label}`}
          onPress={toggle}
        >
          {show ? '隐藏' : '显示'}
        </Button>
        <Button
          size="sm"
          variant="danger-soft"
          isDisabled={clearedSecrets.has(key)}
          onPress={() => setClearTarget(key)}
        >
          {clearedSecrets.has(key) ? '已清除' : '清除'}
        </Button>
      </div>
      {clearedSecrets.has(key) ? (
        <p className="text-[11px] text-amber-300/70">已标记清除，点「保存改动」后生效。</p>
      ) : null}
      <FieldError>{formErrors[key]}</FieldError>
      {secretDisabled ? <p className="text-sm text-amber-200">保存新密钥前，请让部署管理员配置 CONFIG_KEK。</p> : null}
    </TextField>
  );

  if (loading && !view) {
    return (
      <div>
        <PageHeader title="邮件与中继" />
        <Busy label="正在读取配置…" />
      </div>
    );
  }

  // 角色刚被降权时服务端会回 403 admin_required：不再显示「重试」让人反复撞墙，
  // 换成带下一步的无权限页（联系管理员 / 去其他页面）。
  if (errorCode === 'admin_required') {
    return (
      <NoAccess
        title="邮件与中继"
        description="管理通知邮件和默认中继"
        email={getSession()?.email ?? null}
      />
    );
  }

  if (error && !view) {
    return (
      <div>
        <PageHeader
          title="邮件与中继"
          actions={
            <Button variant="tertiary" onPress={() => void load()}>
              重试
            </Button>
          }
        />
        <ErrorNote>{error}</ErrorNote>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="邮件与中继"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {saved ? <span role="status" className="text-sm text-emerald-300">已保存</span> : null}
            {changedCount > 0 ? (
              <Button variant="tertiary" isDisabled={saving} onPress={() => void load()}>撤销改动</Button>
            ) : null}
            <Button variant="primary" isDisabled={loading || saving || changedCount === 0} onPress={() => void save()}>
              {saving ? '保存中…' : '保存改动'}
            </Button>
          </div>
        }
      />

      {saveError ? (
        <div className="mb-4">
          <ErrorNote>{saveError}</ErrorNote>
        </div>
      ) : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="max-w-3xl space-y-4">
        <Panel title="邮件" bodyClassName="pt-4">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
              <span className={LABEL_CLASS}>发信方式</span>
              <Select
                className="w-[240px] max-w-full"
                aria-label="发信方式"
                value={emailProvider}
                onChange={(key) => {
                  if (key) setValue('EMAIL_PROVIDER', String(key));
                }}
              >
                <Select.Trigger>
                  <Select.Value />
                  <Select.Indicator />
                </Select.Trigger>
                <Select.Popover>
                  <ListBox>
                    {EMAIL_PROVIDER_OPTIONS.map((option) => (
                      <ListBox.Item key={option.value} id={option.value} textValue={option.label}>
                        {option.label}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    ))}
                  </ListBox>
                </Select.Popover>
              </Select>
            </div>
            <details open={emailProvider === 'resend' || showMailFields}>
              <summary className="w-fit cursor-pointer py-2 text-sm text-white/75">Resend 配置</summary>
              <div className="mt-2 space-y-4">
                <TextField
                  className="flex flex-col gap-1.5"
                  isInvalid={Boolean(formErrors.EMAIL_FROM)}
                >
                  <Label className={LABEL_CLASS}>发件人</Label>
                  <Input
                    placeholder="Hrafnspan <no-reply@你的域名>"
                    value={draft.EMAIL_FROM ?? ''}
                    onChange={(event) => setValue('EMAIL_FROM', event.target.value)}
                  />
                  <FieldError>{formErrors.EMAIL_FROM}</FieldError>
                </TextField>

                <TextField
                  className="flex flex-col gap-1.5"
                  isInvalid={Boolean(formErrors.RESET_BASE_URL)}
                >
                  <Label className={LABEL_CLASS}>密码重置链接前缀</Label>
                  <Input
                    placeholder="https://你的控制台地址"
                    value={draft.RESET_BASE_URL ?? ''}
                    onChange={(event) => setValue('RESET_BASE_URL', event.target.value)}
                  />
                  {emailProvider === 'resend' && !draft.RESET_BASE_URL?.trim() ? (
                    <p className="text-sm text-white/65">留空时无法发送密码重置邮件。</p>
                  ) : null}
                  <FieldError>{formErrors.RESET_BASE_URL}</FieldError>
                </TextField>

                {secretField(
                  'RESEND_API_KEY',
                  'Resend API Key',
                  secretPlaceholder('RESEND_API_KEY'),
                  showResend,
                  () => setShowResend((current) => !current),
                )}

                <div className="h-px bg-white/8" />

                <div className="flex flex-col gap-1.5">
                  <form
                    noValidate
                    className="flex flex-wrap items-start gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void sendTest();
                    }}
                  >
                    <TextField
                      className="flex min-w-0 flex-1 basis-48 flex-col gap-1.5"
                      aria-label="测试邮件收件地址"
                      isInvalid={testEmailError !== null}
                    >
                      <Input
                        type="email"
                        placeholder="收件地址，例如 you@example.com"
                        value={testTo}
                        onChange={(event) => {
                          setTestTo(event.target.value);
                          if (testEmailError) setTestEmailError(null);
                        }}
                      />
                      <FieldError>{testEmailError}</FieldError>
                    </TextField>
                    <Button type="submit" variant="secondary" isDisabled={!canSendTest || testing}>
                      {testing ? '发送中…' : '发送测试邮件'}
                    </Button>
                  </form>
                  {!canSendTest && emailProvider === 'resend' ? (
                    <p className="text-sm text-white/65">请先保存邮件配置，再发送测试邮件。</p>
                  ) : null}
                </div>
              </div>
            </details>
          </div>
        </Panel>

        {items.has('REGISTRATION_EMAIL_VERIFICATION') || items.has('ALLOW_REGISTRATION') ? (
          <Panel title="注册" bodyClassName="pt-4">
            <div className="flex flex-col gap-5">
              <Switch
                className="w-full"
                isSelected={registrationOpen}
                onChange={(selected) => setValue('ALLOW_REGISTRATION', selected ? 'on' : 'off')}
                isDisabled={loading || saving}
              >
                <Switch.Content className="min-h-11 w-full justify-between text-left">
                  <span className="min-w-0">
                    <Label className="text-sm font-medium text-white/90">允许公开注册</Label>
                    <span className="mt-1 block text-sm text-white/65">
                      关闭后只能凭邀请码注册。首个管理员注册成功时，服务端会自动关闭这一项。
                    </span>
                  </span>
                  <Switch.Control><Switch.Thumb /></Switch.Control>
                </Switch.Content>
              </Switch>

              <Switch
                className="w-full"
                isSelected={registrationVerification}
                onChange={(selected) => setValue('REGISTRATION_EMAIL_VERIFICATION', selected ? 'on' : 'off')}
                isDisabled={loading || saving}
              >
                <Switch.Content className="min-h-11 w-full justify-between text-left">
                  <span className="min-w-0">
                    <Label className="text-sm font-medium text-white/90">注册需验证邮箱</Label>
                    <span className="mt-1 block text-sm text-white/65">
                      新用户输入邮件中的验证码后，才能创建账号。
                    </span>
                  </span>
                  <Switch.Control><Switch.Thumb /></Switch.Control>
                </Switch.Content>
              </Switch>
            </div>
          </Panel>
        ) : null}

        <Panel title="中继" bodyClassName="pt-4">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
              <span className={LABEL_CLASS}>中继模式</span>
              <Select
                className="w-[240px] max-w-full"
                aria-label="中继模式"
                value={relayMode}
                onChange={(key) => {
                  if (key) setValue('RELAY_MODE', String(key));
                }}
              >
                <Select.Trigger>
                  <Select.Value />
                  <Select.Indicator />
                </Select.Trigger>
                <Select.Popover>
                  <ListBox>
                    {RELAY_MODE_OPTIONS.map((option) => (
                      <ListBox.Item key={option.value} id={option.value} textValue={option.label}>
                        {option.label}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    ))}
                  </ListBox>
                </Select.Popover>
              </Select>
            </div>
            <details open={relayMode === 'vps' || showSection(VPS_FIELDS)}>
              <summary className="w-fit cursor-pointer py-2 text-sm text-white/75">自建中继配置</summary>
              <div className="mt-2 space-y-4">
                <TextField className="flex flex-col gap-1.5" isInvalid={Boolean(formErrors.RELAY_URL)}>
                  <Label className={LABEL_CLASS}>信令地址</Label>
                  <Input
                    placeholder="relay.example.com:9802"
                    value={draft.RELAY_URL ?? ''}
                    onChange={(event) => setValue('RELAY_URL', event.target.value)}
                  />
                  <FieldError>{formErrors.RELAY_URL}</FieldError>
                </TextField>
                <TextField className="flex flex-col gap-1.5" isInvalid={Boolean(formErrors.RELAY_ADDR)}>
                  <Label className={LABEL_CLASS}>媒体地址</Label>
                  <Input
                    placeholder="203.0.113.7:9802"
                    value={draft.RELAY_ADDR ?? ''}
                    onChange={(event) => setValue('RELAY_ADDR', event.target.value)}
                  />
                  <FieldError>{formErrors.RELAY_ADDR}</FieldError>
                </TextField>
              </div>
            </details>
            <details open={relayMode === 'turn' || showSection(TURN_FIELDS)}>
              <summary className="w-fit cursor-pointer py-2 text-sm text-white/75">Cloudflare TURN 配置</summary>
              <div className="mt-2 space-y-4">
                <TextField className="flex flex-col gap-1.5" isInvalid={Boolean(formErrors.TURN_KEY_ID)}>
                  <Label className={LABEL_CLASS}>TURN Key ID</Label>
                  <Input
                    value={draft.TURN_KEY_ID ?? ''}
                    onChange={(event) => setValue('TURN_KEY_ID', event.target.value)}
                  />
                  <FieldError>{formErrors.TURN_KEY_ID}</FieldError>
                </TextField>

                {secretField(
                  'TURN_KEY_SECRET',
                  'TURN Key Secret',
                  secretPlaceholder('TURN_KEY_SECRET'),
                  showTurnSecret,
                  () => setShowTurnSecret((current) => !current),
                )}

                <NumberField
                  className="flex w-[220px] flex-col gap-1.5"
                  minValue={60}
                  maxValue={86_400}
                  value={draft.TURN_TTL_SECONDS ? Number(draft.TURN_TTL_SECONDS) : undefined}
                  onChange={(value) => setValue('TURN_TTL_SECONDS', value === null ? '' : String(value))}
                  isInvalid={Boolean(formErrors.TURN_TTL_SECONDS)}
                >
                  <Label className={LABEL_CLASS}>凭据有效期（秒）</Label>
                  <NumberField.Group>
                    <NumberField.DecrementButton />
                    <NumberField.Input placeholder="86400" />
                    <NumberField.IncrementButton />
                  </NumberField.Group>
                  <FieldError>{formErrors.TURN_TTL_SECONDS}</FieldError>
                </NumberField>
              </div>
            </details>
          </div>
        </Panel>
        <RelayDirectoryPanel />
        {view ? (
          <details className="rounded-xl border border-white/10 px-4 py-3">
            <summary className="w-fit cursor-pointer text-sm text-white/75">配置来源</summary>
            <div className="mt-4">
              <SourceSummaryLine items={view.items} />
              <dl className="space-y-3">
                {view.items.map((item) => (
                  <div key={item.key} className="grid gap-1 sm:grid-cols-[12rem_minmax(0,1fr)]">
                    <dt className="orm-mono break-all text-white/65">{item.key}</dt>
                    <dd><SettingStatus item={item} defaultLabel={SOURCE_DEFAULT_LABEL[item.key]} /></dd>
                  </div>
                ))}
              </dl>
            </div>
          </details>
        ) : null}
      </div>

      <ConfirmModal
        isOpen={clearTarget !== null}
        onOpenChange={(open) => {
          if (!open) setClearTarget(null);
        }}
        title="清除这项机密？"
        description={clearSecretWarning(clearTarget ? items.get(clearTarget) : undefined)}
        confirmText="标记清除"
        danger
        onConfirm={() => {
          if (clearTarget) clearSecret(clearTarget);
          setClearTarget(null);
        }}
      />
    </div>
  );
}
