import { describe, expect, it } from 'vitest';
import { parseEmails } from './relays';

describe('parseEmails', () => {
  it('拆分逗号/中文逗号/空白并去重', () => {
    expect(parseEmails(' A@Example.com, b@example.com，a@example.com  c@example.com ')).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);
  });

  it('空串得到空数组，非法项保留给服务端报错', () => {
    expect(parseEmails('   ')).toEqual([]);
    expect(parseEmails('not-an-email')).toEqual(['not-an-email']);
  });
});
