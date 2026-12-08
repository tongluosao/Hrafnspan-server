/**
 * 控制台自用的 CSV 编解码（RFC 4180 实用子集）：引号包裹、"" 转义、引号内换行、CRLF、BOM 都能解析；
 * 生成按需加引号、行分隔 CRLF；= + - @ 开头的字符串前置单引号中和公式注入，解析时还原。
 * 整行无字符的空行不产生记录，结尾换行不会多出一行。
 */

/** UTF-8 BOM。Excel 靠它判断 UTF-8，否则中文会乱码。 */
export const CSV_BOM = '\uFEFF';

/** 去掉开头的 BOM（没有就原样返回）。 */
export function stripBom(text: string): string {
  return text.startsWith(CSV_BOM) ? text.slice(1) : text;
}

/** 加 BOM；已经带 BOM 时不重复加。 */
export function withBom(text: string): string {
  return text.startsWith(CSV_BOM) ? text : CSV_BOM + text;
}

/** CSV 公式注入防护：去掉前导空白后以 = + - @ 开头即前置单引号，只作用于字符串列。 */
export const CSV_FORMULA_LEAD = /^\s*[=+\-@]/;

/** 导出：命中公式引导符时前置一个单引号，强制表格软件按文本显示。 */
export function neutralizeFormula(value: string): string {
  return CSV_FORMULA_LEAD.test(value) ? `'${value}` : value;
}

/** 导入：只在「一个 ' 后紧跟公式引导符」时去掉一个单引号，保证导出再导入逐格不变。 */
export function restoreFormula(value: string): string {
  return value.startsWith("'") && CSV_FORMULA_LEAD.test(value.slice(1)) ? value.slice(1) : value;
}

/** 解析成「行 × 列」；空字符串/纯空白行返回 []。引号只在字段开头生效。 */
export function parseCsv(text: string): string[][] {
  const input = stripBom(text);
  if (input.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let fieldStarted = false;
  let inQuotes = false;

  const endField = (): void => {
    // 与 csvCell 对称：导出时加的单引号在这里去掉，parseCsv(csvDocument(rows)) 才能逐格还原。
    row.push(restoreFormula(field));
    field = '';
    fieldStarted = false;
  };
  const endRow = (): void => {
    endField();
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];

    if (inQuotes) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }
    if (char === ',') {
      endField();
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      if (row.length === 0 && !fieldStarted && field.length === 0) row = [];
      else endRow();
      continue;
    }

    field += char;
    fieldStarted = true;
  }

  // 文件末尾没有换行时把最后一行收掉；空行不产出记录。
  if (fieldStarted || field.length > 0 || row.length > 0) endRow();
  return rows;
}

/** 单个单元格转义：先中和公式注入，再按需加引号（内部引号翻倍）。 */
export function csvCell(value: string): string {
  const raw = value ?? '';
  const text = neutralizeFormula(raw);
  if (text === '') return '';
  // 首尾空白按原值判断：中和后开头的空白会挪到单引号后面，不能因此漏掉引号。
  const mustQuote = /[",\r\n]/.test(text) || raw !== raw.trim();
  return mustQuote ? '"' + text.replace(/"/g, '""') + '"' : text;
}

/** 行 × 列 → CRLF 分隔的文本（不含 BOM，结尾不带换行）。 */
export function formatCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map((cell) => csvCell(cell ?? '')).join(',')).join('\r\n');
}

/** 可直接下载的完整文档：BOM + CRLF 行 + 结尾换行（便于 diff / 追加）。 */
export function csvDocument(rows: readonly (readonly string[])[]): string {
  const body = formatCsv(rows);
  return body.length === 0 ? CSV_BOM : withBom(body + '\r\n');
}
