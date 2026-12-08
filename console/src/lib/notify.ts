import { toast } from '@heroui/react';

/** 统一的通知入口：toast 自带队列，页面一律走这里，便于统一改文案与级别。 */
export const notify = {
  success(message: string): void {
    toast.success(message);
  },
  error(message: string): void {
    toast.danger(message, { timeout: 6000 });
  },
  warning(message: string): void {
    toast.warning(message);
  },
  info(message: string): void {
    toast.info(message);
  },
};
