import { Button } from '@heroui/react';
import { navigate } from '../lib/router';
import { EmptyHint, PageHeader } from './ui';

/**
 * 「需要管理员权限」的统一拒绝页：标题与说明沿用目标页 PAGE_META，并给出可执行的下一步。
 * 用在 ConsoleShell 的路由兜底与页面内 403 admin_required 两处；只做展示与站内跳转，不发请求。
 */
export interface NoAccessProps {
  /** 目标页标题（与 PAGE_META 一致，避免出现「无权限」和真页面两个标题）。 */
  title: string;
  /** 目标页本来能做什么（取自 PAGE_META 的 hint）。 */
  description: string;
  /** 当前账号邮箱：方便用户直接复制给管理员开通。 */
  email?: string | null;
}

export default function NoAccess({ title, description, email }: NoAccessProps) {
  const who = email ? `当前账号 ${email} 是普通成员` : '当前账号是普通成员';
  return (
    <div className="max-w-[1100px]">
      <PageHeader title={title} description={description} />
      <EmptyHint
        title="需要管理员权限"
        description={
          `${who}，不能打开「${title}」。这一页只对管理员开放：请联系 Hrafnspan 的部署管理员，` +
          '把上面的账号邮箱发给他开通；如果管理员角色刚被授予，退出登录再重新登录即可刷新角色。' +
          '设备、会话、审计（仅本人）、账号安全、中继与健康自检不受影响。'
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" onPress={() => navigate('devices')}>
              返回设备页
            </Button>
            <Button variant="tertiary" onPress={() => navigate('diagnostics')}>
              查看连接诊断
            </Button>
          </div>
        }
      />
    </div>
  );
}
