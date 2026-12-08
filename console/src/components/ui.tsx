import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  Alert,
  Button,
  Card,
  Chip,
  Modal,
  Spinner,
  Typography,
  useOverlayState,
} from '@heroui/react';
import { IconChevron } from './icons';
import { notify } from '../lib/notify';

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="orm-rise mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <Typography.Heading level={2} className="text-[26px] font-semibold tracking-tight">
          {title}
        </Typography.Heading>
        {description ? (
          <Typography.Paragraph className="mt-1 max-w-2xl text-sm text-white/45">
            {description}
          </Typography.Paragraph>
        ) : null}
      </div>
      {actions ? (
        <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
          {actions}
        </div>
      ) : null}
    </div>
  );
}

export function Panel({
  title,
  description,
  actions,
  children,
  className = '',
  bodyClassName = '',
}: {
  title?: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <Card
      className={
        'border border-white/8 bg-white/[0.035] shadow-[0_18px_60px_-40px_rgba(0,0,0,0.9)] ' + className
      }
    >
      {title || description || actions ? (
        <Card.Header className="flex flex-row flex-wrap items-start justify-between gap-3 px-5 pt-5">
          <div>
            <Card.Title className="text-base font-semibold">{title}</Card.Title>
            {description ? (
              <Card.Description className="mt-1 text-sm leading-relaxed text-white/65">
                {description}
              </Card.Description>
            ) : null}
          </div>
          {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
        </Card.Header>
      ) : null}
      <Card.Content className={'px-5 pb-5 ' + bodyClassName}>{children}</Card.Content>
    </Card>
  );
}

export function StatTile({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  tone?: 'default' | 'accent' | 'success' | 'warning';
}) {
  const ring =
    tone === 'accent'
      ? 'from-indigo-500/25 to-transparent'
      : tone === 'success'
        ? 'from-emerald-500/20 to-transparent'
        : tone === 'warning'
          ? 'from-amber-500/20 to-transparent'
          : 'from-white/10 to-transparent';
  return (
    <div className="relative overflow-hidden rounded-2xl border border-white/8 bg-white/[0.03] px-5 py-4">
      <div className={'pointer-events-none absolute inset-x-0 top-0 h-20 bg-gradient-to-b ' + ring} />
      <div className="relative text-sm font-medium text-white/70">
        {label}
      </div>
      <div className="orm-stat-value relative mt-2 text-[28px] font-semibold leading-none text-white">
        {value}
      </div>
      {hint ? <div className="relative mt-2 text-sm text-white/65">{hint}</div> : null}
    </div>
  );
}

export function EmptyHint({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  /** 可选的下一步操作：空态/无权限态要能点出去，不能只给一句话。 */
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-white/10 px-6 py-10 text-center">
      <div className="text-base font-medium text-white/80">{title}</div>
      {description ? <div className="max-w-md text-sm text-white/65">{description}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function Busy({ label = '加载中' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-3 py-16 text-sm text-white/45">
      <Spinner />
      {label}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <Alert status="danger" className="mb-4">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>操作失败</Alert.Title>
        <Alert.Description>{children}</Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

export function StatusChip({
  tone,
  children,
}: {
  tone: 'default' | 'success' | 'warning' | 'danger' | 'accent';
  children: ReactNode;
}) {
  const color = tone === 'danger' ? 'danger' : tone === 'success' ? 'success' : tone === 'warning' ? 'warning' : tone === 'accent' ? 'accent' : 'default';
  return (
    <Chip size="sm" variant="soft" color={color} className="whitespace-nowrap">
      <Chip.Label>{children}</Chip.Label>
    </Chip>
  );
}

/** 受控确认框：按钮的 onPress 传 open；确认回调抛错时不关闭，交给调用方提示。 */
export function ConfirmDialog({
  title,
  description,
  confirmText = '确认',
  danger = false,
  onConfirm,
  children,
}: {
  title: string;
  description: ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  children: (open: () => void) => ReactNode;
}) {
  const state = useOverlayState();
  const [busy, setBusy] = useState(false);
  const run = async (): Promise<void> => {
    setBusy(true);
    try {
      await onConfirm();
      state.close();
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {children(state.open)}
      <Modal state={state}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="max-w-md">
              <Modal.Header>
                <Modal.Heading>{title}</Modal.Heading>
              </Modal.Header>
              <Modal.Body className="text-sm leading-relaxed text-white/60">{description}</Modal.Body>
              <Modal.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={state.close} isDisabled={busy}>
                  取消
                </Button>
                <Button
                  variant={danger ? 'danger' : 'primary'}
                  onPress={() => void run()}
                  isDisabled={busy}
                >
                  {busy ? '处理中…' : confirmText}
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </>
  );
}

/** 一行提示条，统一 ErrorNote 之外的 info/success/warning 场景。 */
export function Notice({
  status,
  title,
  children,
  className = '',
}: {
  status: 'default' | 'accent' | 'success' | 'warning' | 'danger';
  title?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Alert status={status} className={className}>
      <Alert.Indicator />
      <Alert.Content>
        {title ? <Alert.Title>{title}</Alert.Title> : null}
        <Alert.Description>{children}</Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

/** 键值明细表：设置、健康检查、中继配置等信息块统一用它。 */
export function DetailList({
  items,
  className = '',
}: {
  items: { label: ReactNode; value: ReactNode }[];
  className?: string;
}) {
  return (
    <dl className={'overflow-hidden rounded-xl border border-white/8 ' + className}>
      {items.map((item, index) => (
        <div
          key={index}
          className={
            'grid gap-1 px-4 py-3 sm:grid-cols-[200px_minmax(0,1fr)] sm:gap-4 ' +
            (index > 0 ? 'border-t border-white/6' : '')
          }
        >
          <dt className="text-xs text-white/40 sm:pt-0.5">{item.label}</dt>
          <dd className="min-w-0 break-words text-sm text-white/80">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 复制按钮：剪贴板不可用时给出明确提示，不静默失败。 */
export function CopyButton({
  text,
  label = '复制',
  successText = '已复制到剪贴板',
  variant = 'ghost',
  size = 'sm',
  className = '',
}: {
  text: string;
  label?: string;
  successText?: string;
  variant?: 'primary' | 'secondary' | 'tertiary' | 'ghost' | 'outline' | 'danger' | 'danger-soft';
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      notify.success(successText);
    } catch {
      notify.warning('浏览器不允许写剪贴板，请手动选择文本复制');
    }
  };
  return (
    <Button
      size={size}
      variant={variant}
      className={className}
      isDisabled={!text}
      onPress={() => void copy()}
    >
      {label}
    </Button>
  );
}

/** 未登录页（忘记密码 / 重置密码）的统一外壳，与 LoginPage 的深色卡片一致。 */
export function AuthShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="orm-app-bg flex min-h-full items-center justify-center px-4 py-10">
      <div className="orm-auth-card w-full max-w-md p-6 sm:p-9">
        <Typography.Heading level={2} className="text-2xl font-semibold tracking-tight">
          {title}
        </Typography.Heading>
        {description ? (
          <p className="mt-2 text-sm leading-relaxed text-white/70">{description}</p>
        ) : null}
        <div className="mt-6">{children}</div>
      </div>
    </div>
  );
}

/** 受控确认弹层：页面用 state 控制，用于表格行内的断开/吊销/删除等危险操作。 */
export function ConfirmModal({
  isOpen,
  onOpenChange,
  title,
  description,
  confirmText = '确认',
  danger = false,
  onConfirm,
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  title: string;
  description: ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}) {
  const state = useOverlayState({ isOpen, onOpenChange });
  const [busy, setBusy] = useState(false);
  const run = async (): Promise<void> => {
    setBusy(true);
    try {
      await onConfirm();
      state.close();
    } catch {
    // 调用方已经提示错误；保持弹层打开，方便重试。
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal state={state}>
      <Modal.Backdrop>
        <Modal.Container>
          <Modal.Dialog className="max-w-md">
            <Modal.Header>
              <Modal.Heading>{title}</Modal.Heading>
            </Modal.Header>
            <Modal.Body className="text-sm leading-relaxed text-white/60">{description}</Modal.Body>
            <Modal.Footer className="flex justify-end gap-2">
              <Button variant="tertiary" onPress={state.close} isDisabled={busy}>
                取消
              </Button>
              <Button
                variant={danger ? 'danger' : 'primary'}
                onPress={() => void run()}
                isDisabled={busy}
              >
                {busy ? '处理中…' : confirmText}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

export const FIELD_CLASS = 'flex flex-col gap-1.5';
export const LABEL_CLASS = 'text-sm font-medium text-white/80';

export { IconChevron };
