import { describe, expect, it } from 'vitest';
import {
  CSV_BOM,
  CSV_FORMULA_LEAD,
  csvCell,
  csvDocument,
  formatCsv,
  neutralizeFormula,
  parseCsv,
  restoreFormula,
  stripBom,
  withBom,
} from './csv';

describe('parseCsv', () => {
  it('吃掉 BOM，按 CRLF 切行切列', () => {
    const text = CSV_BOM + '名称,指纹\r\n工作机,sha256:9f2c\r\n台式机,sha256:1a2b\r\n';
    expect(parseCsv(text)).toEqual([
      ['名称', '指纹'],
      ['工作机', 'sha256:9f2c'],
      ['台式机', 'sha256:1a2b'],
    ]);
  });

  it('双引号内的逗号、换行、"" 转义都能还原', () => {
    const text = '名称,备注\r\n"工作,机","他说""好""\r\n第二行"\r\n';
    expect(parseCsv(text)).toEqual([
      ['名称', '备注'],
      ['工作,机', '他说"好"\r\n第二行'],
    ]);
  });

  it('空字段保留，只有结尾换行不会多出一行', () => {
    expect(parseCsv('a,,c\r\n,,\r\n')).toEqual([
      ['a', '', 'c'],
      ['', '', ''],
    ]);
    expect(parseCsv('a,b')).toEqual([['a', 'b']]);
  });

  it('LF / 单独 CR 都按换行处理，纯空行与空文本返回 []', () => {
    expect(parseCsv('a,b\nc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('a,b\rc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('a\n\n\nb')).toEqual([['a'], ['b']]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('\r\n')).toEqual([]);
  });

  it('引号只在字段开头生效，字段中间的引号按字面保留', () => {
    expect(parseCsv('a"b,c')).toEqual([['a"b', 'c']]);
  });
});

describe('csvCell / formatCsv / csvDocument', () => {
  it('含逗号、引号、换行或首尾空白的单元格才加引号', () => {
    expect(csvCell('工作机')).toBe('工作机');
    expect(csvCell('')).toBe('');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('a"b')).toBe('"a""b"');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell(' 前后有空格 ')).toBe('" 前后有空格 "');
  });

  it('formatCsv 用 CRLF 连接，csvDocument 带 BOM 与结尾换行', () => {
    const rows = [
      ['名称', '状态'],
      ['工作,机', '在线'],
    ];
    expect(formatCsv(rows)).toBe('名称,状态\r\n"工作,机",在线');
    expect(csvDocument(rows)).toBe(CSV_BOM + '名称,状态\r\n"工作,机",在线\r\n');
  });

  it('导出再解析能逐格还原（含换行、引号、空字段）', () => {
    const rows = [
      ['名称', '指纹', '备注'],
      ['工作,机', 'sha256:9f2c', ''],
      ['带"引号"', 'sha256:1a2b', '第一行\r\n第二行'],
      ['空格 ', '', '中文'],
    ];
    expect(parseCsv(csvDocument(rows))).toEqual(rows);
  });

  it('BOM 只加一次，stripBom 幂等', () => {
    expect(withBom(withBom('a'))).toBe(CSV_BOM + 'a');
    expect(stripBom(stripBom(CSV_BOM + 'a'))).toBe('a');
    expect(stripBom('a')).toBe('a');
  });
});

describe('CSV 公式注入中和（与服务端 src/api/audit.ts 同一规则）', () => {
  it('规则 = 去掉前导空白后仍以 = + - @ 开头', () => {
    expect(CSV_FORMULA_LEAD.test('=1+1')).toBe(true);
    expect(CSV_FORMULA_LEAD.test('+cmd')).toBe(true);
    expect(CSV_FORMULA_LEAD.test('-2')).toBe(true);
    expect(CSV_FORMULA_LEAD.test('@SUM(A1)')).toBe(true);
    expect(CSV_FORMULA_LEAD.test('  =1+1')).toBe(true);
    expect(CSV_FORMULA_LEAD.test('\t=1+1')).toBe(true);
    expect(CSV_FORMULA_LEAD.test('1+1')).toBe(false);
    expect(CSV_FORMULA_LEAD.test('a-b')).toBe(false);
    expect(CSV_FORMULA_LEAD.test('工作机')).toBe(false);
  });

  it('导出单元格以单引号开头：= + - @ 与前导空白都中和，普通值逐字节不变', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+cmd')).toBe("'+cmd");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(neutralizeFormula('=1+1')).toBe("'=1+1");
    expect(neutralizeFormula('工作机')).toBe('工作机');
    // 前导空白：中和后单引号在最前，原始空白仍按「首尾空白」规则整体加引号。
    expect(csvCell(' =1+1')).toBe("\"' =1+1\"");
    expect(csvCell('工作机')).toBe('工作机');
    expect(csvCell('1+1')).toBe('1+1');
    expect(csvCell('')).toBe('');
  });

  it('restoreFormula 只去掉「一个单引号 + 公式引导符」，普通单引号名称不动', () => {
    expect(restoreFormula("'=1+1")).toBe('=1+1');
    expect(restoreFormula("'+cmd")).toBe('+cmd');
    expect(restoreFormula("'-2")).toBe('-2');
    expect(restoreFormula("'@SUM")).toBe('@SUM');
    expect(restoreFormula("'  =1+1")).toBe('  =1+1');
    expect(restoreFormula("'工作机")).toBe("'工作机");
    expect(restoreFormula('=1+1')).toBe('=1+1');
    expect(restoreFormula('')).toBe('');
  });

  it('导出 → 导入逐格不变（含公式单元格、表头、逗号/引号/换行/空白）', () => {
    const rows = [
      ['=字段名', '备注'],
      ['=1+1', '普通'],
      ['+cmd', ''],
      ['-2', '含,逗号'],
      ['@SUM(A1:A2)', '带"引号"'],
      ['=HYPERLINK("http://evil.example","x")', '函数'],
      [' =1+1', '前导空格'],
      ['\t=1+1', '前导 TAB'],
    ];
    const csv = csvDocument(rows);

    // 原始文本里每一格都以单引号开头（前导空白的那格被整体加引号，单引号紧随引号）。
    expect(csv).toContain("'=字段名");
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'+cmd");
    expect(csv).toContain("'-2");
    expect(csv).toContain("'@SUM(A1:A2)");

    expect(parseCsv(csv)).toEqual(rows);
  });

  it('手工 CSV 里的单引号前缀同样还原（引号包裹不影响）', () => {
    expect(parseCsv("\"'=1+1\"")).toEqual([['=1+1']]);
    expect(parseCsv("'=1+1,+cmd\r\n'@SUM,-2")).toEqual([
      ['=1+1', '+cmd'],
      ['@SUM', '-2'],
    ]);
  });
});
