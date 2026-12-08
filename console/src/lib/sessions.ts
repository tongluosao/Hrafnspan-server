/**
 * 会合会话视图：服务端 /api/sessions 返回的是 D1 索引快照（DO 不能枚举），
 * 状态判断与颜色只在这里维护，页面不再各写一份。
 */
export type SessionState = 'waiting' | 'answered' | 'closed' | 'expired';

export interface SessionView {
  id: string;
  state: SessionState;
  initiatorDeviceId: string;
  targetDeviceId: string;
  createdAt: number;
  deadline: number;
  updatedAt: number;
}

/** 未知状态按 closed 展示：不要伪装成「进行中」。 */
export function normalizeSessionState(value: unknown): SessionState {
  return value === 'waiting' || value === 'answered' || value === 'expired' ? value : 'closed';
}

export function sessionStateLabel(state: SessionState): string {
  switch (state) {
    case 'waiting':
      return '等待应答';
    case 'answered':
      return '已应答';
    case 'closed':
      return '已关闭';
    case 'expired':
      return '已过期';
  }
}

export function sessionStateTag(state: SessionState): 'processing' | 'success' | 'default' | 'warning' {
  switch (state) {
    case 'waiting':
      return 'processing';
    case 'answered':
      return 'success';
    case 'expired':
      return 'warning';
    case 'closed':
      return 'default';
  }
}

/** 只有还在流程里的会话才值得显示「断开」；已关闭的保留记录。 */
export function canKickSession(state: SessionState): boolean {
  return state === 'waiting' || state === 'answered';
}

export function sessionListPath(limit = 20): string {
  return `/api/sessions?limit=${limit}`;
}

/** 回答窗口（deadline - createdAt）的粗略描述，用于列表提示。 */
export function sessionWindowSeconds(session: Pick<SessionView, 'createdAt' | 'deadline'>): number {
  const seconds = Math.round((session.deadline - session.createdAt) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}
