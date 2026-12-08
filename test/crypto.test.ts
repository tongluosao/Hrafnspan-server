import { describe, expect, it } from 'vitest';
import { PBKDF2_ITERATIONS, PBKDF2_MAX_ITERATIONS } from '../src/lib/crypto';

/** 锁住 PBKDF2 迭代次数 100000：Workers 有硬上限（超过即 500），本地 workerd 不拦。 */
describe('PBKDF2 参数', () => {
  it('迭代次数不超过 Workers 运行时上限', () => {
    expect(PBKDF2_MAX_ITERATIONS).toBe(100_000);
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(PBKDF2_MAX_ITERATIONS);
  });
});
