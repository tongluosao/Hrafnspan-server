/** 角色判定的唯一来源：单独成文件让导航过滤不必 import 数据层；只有 role === 'admin' 才算管理员。 */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === 'admin';
}
