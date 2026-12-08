/**
 * 运行时配置页的纯逻辑：表单初值、改动计算、机密提示与来源文案。
 * 机密留空即不改、清空才发 null、普通值 trim 后比较。
 * source 口径与服务端一致：db 库值可用 / env 只有环境变量 / unset 都没有；页面不能把 env、unset 画成「已保存」。
 */

export interface SettingItem {
  key: string;
  secret: boolean;
  source: 'db' | 'env' | 'unset';
  hasValue: boolean;
  value?: string;
  updatedAt?: number;
  updatedBy?: string;
}

export interface SettingsView {
  ok: boolean;
  kekConfigured: boolean;
  items: SettingItem[];
}

export const SOURCE_TAG: Record<SettingItem['source'], { color: string; text: string }> = {
  db: { color: 'green', text: '数据库' },
  env: { color: 'blue', text: '环境变量' },
  unset: { color: 'default', text: '未配置' },
};

/** 未配置时运行时实际采用的默认值（服务端硬编码，见 src/api/relay.ts、src/lib/email.ts）。 */
export const SOURCE_DEFAULT_LABEL: Record<string, string> = {
  EMAIL_PROVIDER: 'off',
  ALLOW_REGISTRATION: 'off',
  REGISTRATION_EMAIL_VERIFICATION: 'off',
  RELAY_MODE: 'off',
};

/** 表单初值：机密永远是空串（不回显），普通值用库里的或环境变量给的。 */
export function toDraft(items: SettingItem[]): Record<string, string> {
  const draft: Record<string, string> = {};
  for (const item of items) draft[item.key] = item.secret ? '' : (item.value ?? '');
  return draft;
}

/**
 * 计算要 PUT 的 values。只有真正变了的键才进 payload：
 * - 机密：清空按钮 → null；输入框非空 → 新值；否则不提交；
 * - 普通值：trim 后与当前值不同才提交（空串等于删除，回落到环境变量）。
 */
export function computeChanges(
  items: SettingItem[],
  draft: Record<string, string>,
  clearedSecrets: ReadonlySet<string>,
): Record<string, string | null> {
  const values: Record<string, string | null> = {};
  for (const item of items) {
    const typed = draft[item.key] ?? '';
    if (item.secret) {
      if (clearedSecrets.has(item.key)) values[item.key] = null;
      else if (typed.length > 0) values[item.key] = typed;
      continue;
    }
    if (typed.trim() !== (item.value ?? '')) values[item.key] = typed.trim();
  }
  return values;
}

/** 机密输入框的提示语：说清「留空不改」和「保存后清除」的差别。 */
export function secretPlaceholderText(item: SettingItem | undefined, cleared: boolean): string {
  if (cleared) return '保存后清除，回落到环境变量';
  return item?.hasValue ? '已配置，留空表示不改' : '尚未配置';
}

/** 单个配置项「当前生效来源」的说明：非机密写清回落含义，机密不回显值。 */
export function settingStatusHint(item: SettingItem | undefined, defaultLabel?: string): string {
  if (!item) return '服务端没有返回这一项';
  if (item.secret) {
    switch (item.source) {
      case 'db':
        return '已配置：密文存在数据库，接口不回显值';
      case 'env':
        return '已配置：来自环境变量（库里没有可用密文）';
      default:
        return '未配置，相关功能不可用';
    }
  }
  switch (item.source) {
    case 'db':
      return '数据库里的值生效，优先于环境变量';
    case 'env':
      return '数据库里没有可用值（未保存、空值或无法解密），实际生效的是环境变量';
    default:
      return defaultLabel
        ? `未配置，运行时按 ${defaultLabel} 处理`
        : '未配置，运行时使用默认值或该功能不启用';
  }
}

/** 顶部汇总：一眼看出哪些项还在用环境变量、哪些根本没配。 */
export function sourceSummary(items: SettingItem[]): string {
  const counts: Record<SettingItem['source'], number> = { db: 0, env: 0, unset: 0 };
  for (const item of items) {
    if (item.source in counts) counts[item.source] += 1;
  }
  return `共 ${items.length} 项：数据库 ${counts.db} · 环境变量 ${counts.env} · 未配置 ${counts.unset}`;
}

const SECRET_LABELS: Record<string, string> = {
  RESEND_API_KEY: 'Resend API Key',
  TURN_KEY_SECRET: 'TURN Key Secret',
};

/** 清除机密前的确认文案：库里没有可用值时不能承诺回落到环境变量。 */
export function clearSecretWarning(item: SettingItem | undefined): string {
  const label = (item && SECRET_LABELS[item.key]) || '机密';
  if (item?.source === 'db') {
    return `点「保存改动」后会删除数据库里的 ${label}（密文），并回落到环境变量；环境变量也没有的话，该功能会不可用。`;
  }
  const current = item?.source === 'env' ? '环境变量' : '默认值（未配置）';
  return `数据库里没有可用的 ${label}，当前生效的是${current}。点「保存改动」只会给服务端发 null（清掉库里可能残留的旧记录），不会改变当前生效来源。`;
}
