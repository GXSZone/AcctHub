// 报表和审计使用同一行编码，控制字符归一化，公式前缀按文本交付。
export function csvRow(values: string[]) {
  return values
    .map((value) => {
      const text = value.replace(/[\r\n\t]/g, ' ');
      const prefix = /^\s*[=+@-]/.test(text) || /^[\t\r\n]/.test(value) ? "'" : '';
      return `"${prefix}${text.replaceAll('"', '""')}"`;
    })
    .join(',');
}
