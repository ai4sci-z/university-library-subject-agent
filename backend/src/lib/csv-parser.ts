interface CsvOptions { strictColumns?: boolean }
export interface CsvSourceRecord {
  line: number;
  startLine: number;
  endLine: number;
  values: Record<string, string>;
}

function scanCsv(raw: string, options: CsvOptions) {
  const text = raw.replace(/^\uFEFF/, "");
  const records: Array<{ cells: string[]; line: number; startLine: number; endLine: number; blank: boolean }> = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  let closedQuote = false;
  let physicalLine = 1;
  let startLine = 1;
  let hasContent = false;
  const finish = () => {
    record.push(cell);
    records.push({ cells: record, line: records.length + 1, startLine, endLine: physicalLine, blank: !hasContent });
    record = []; cell = ""; closedQuote = false; hasContent = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { cell += '"'; index += 1; }
        else { quoted = false; closedQuote = true; }
      } else {
        cell += char;
        if (char === "\r" || char === "\n") {
          if (char === "\r" && text[index + 1] === "\n") { cell += "\n"; index++; }
          physicalLine++;
        }
      }
    } else if (char === "\r" || char === "\n") {
      finish();
      if (char === "\r" && text[index + 1] === "\n") index++;
      physicalLine++; startLine = physicalLine;
    } else {
      hasContent = true;
      if (char === '"' && cell.length === 0 && !closedQuote) { quoted = true; continue; }
      if (char === ",") { record.push(cell); cell = ""; closedQuote = false; continue; }
      if (options.strictColumns && (char === '"' || closedQuote)) {
        throw new Error("CSV 引号位置不合法");
      }
      cell += char;
    }
  }
  if (quoted) throw new Error("CSV 包含未闭合的引号");
  if (hasContent) finish();

  const headers = records.shift()?.cells.map((header) => header.trim()) ?? [];
  if (headers.length === 0 || headers.some((header) => !header)) throw new Error("CSV 表头不能为空");
  if (new Set(headers).size !== headers.length) throw new Error("CSV 表头不能重复");
  return { headers, records };
}

// Keep the legacy trimmed, nonempty-row contract for catalog imports and export readers.
export function parseCsv(raw: string, options: CsvOptions = {}): Record<string, string>[] {
  const { headers, records } = scanCsv(raw, options);
  if (options.strictColumns && records.some(({ cells, blank }) => !blank && cells.length !== headers.length)) {
    throw new Error("CSV 数据列数必须与表头一致");
  }
  return records.filter(({ cells }) => cells.some((value) => value.trim())).map(({ cells: row }) => {
    return Object.fromEntries(headers.map((header, index) => [header, (row[index] ?? "").trim()]));
  });
}

/** Retains empty data records and untrimmed cells; only physically empty records are skipped. */
export function parseCsvRecords(raw: string, options: CsvOptions = {}) {
  const parsed = scanCsv(raw, options);
  let blankRecordsSkipped = 0;
  const records: CsvSourceRecord[] = [];
  for (const { cells, blank, ...location } of parsed.records) {
    if (blank) { blankRecordsSkipped++; continue; }
    if (options.strictColumns && cells.length !== parsed.headers.length) throw new Error("CSV 数据列数必须与表头一致");
    records.push({ ...location, values: Object.fromEntries(parsed.headers.map((header, index) => [header, cells[index] ?? ""])) });
  }
  return { headers: parsed.headers, records, blankRecordsSkipped };
}
