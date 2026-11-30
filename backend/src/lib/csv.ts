export function csvCell(value: unknown): string {
  let text = value instanceof Date ? value.toISOString() : String(value ?? "");
  // CSV quoting does not prevent spreadsheet formula evaluation of untrusted text.
  if (typeof value === "string" && /^(?:[\s\u0000-\u001f]*[=+@\-＝＋＠－]|[\t\r\n])/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replaceAll('"', '""')}"`;
}

export function createCsv(headers: readonly unknown[], rows: readonly (readonly unknown[])[]): string {
  const lines = [headers.map(csvCell).join(","), ...rows.map((row) => row.map(csvCell).join(","))];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
