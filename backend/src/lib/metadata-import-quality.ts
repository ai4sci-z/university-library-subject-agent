import { z } from "zod";
import { JOURNAL_SOURCE_FIELD_MAPPING } from "./academic-metadata.js";
import { parseCsvRecords } from "./csv-parser.js";
import { buildJournalImportPlan, type JournalImportError, type JournalImportRecord } from "./journal-import-plan.js";
import { buildMetadataImportTrace, type MetadataImportTrace, type MetadataImportCorrection } from "./metadata-import-trace.js";

export const MAX_METADATA_IMPORT_ROWS = 200;
export const MAX_METADATA_IMPORT_CSV_BYTES = 512 * 1024;
export class MetadataImportValidationError extends Error {}
const requiredField = z.enum(["name", "subject", "issn", "publisher", "url", "metadataSourceName", "metadataSourceUrl"]);

export const QualityRulesSchema = z.object({
  requiredFields: z.array(requiredField).min(2).max(7)
    .refine((fields) => new Set(fields).size === fields.length && fields.includes("name") && fields.includes("subject"), "名称和学科始终必填，字段不可重复"),
  maxNameLength: z.number().int().min(1).max(160),
  requireHttps: z.literal(true),
  validateIssn: z.boolean(),
  allowedSubjects: z.array(z.string().trim().min(1).max(40)).max(50)
    .refine((fields) => new Set(fields).size === fields.length, "学科范围不可重复")
}).strict();

export type QualityRules = z.infer<typeof QualityRulesSchema>;
export const DEFAULT_QUALITY_RULES: QualityRules = {
  requiredFields: ["name", "subject"], maxNameLength: 160,
  requireHttps: true, validateIssn: true, allowedSubjects: []
};

export interface MetadataImportPlan {
  schemaVersion: "journal-quality-v1";
  records: JournalImportRecord[];
  errors: JournalImportError[];
  summary: { inputRows: number; validRows: number; invalidRows: number; duplicateRows: number };
  trace?: MetadataImportTrace;
  correction?: MetadataImportCorrection;
}

function validIssn(value: string): boolean {
  if (!/^\d{4}-\d{3}[\dX]$/i.test(value)) return false;
  const digits = value.replace("-", "").toUpperCase();
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += (digits[i] === "X" ? 10 : Number(digits[i])) * (8 - i);
  return sum % 11 === 0;
}

// Conservatively detect common case/accent variants before the database's collation check.
function businessKey(name: string, subject: string): string {
  return JSON.stringify([name, subject].map((value) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()));
}

export function buildMetadataImportPlan(csv: string, inputRules: unknown = DEFAULT_QUALITY_RULES): MetadataImportPlan {
  const rules = QualityRulesSchema.parse(inputRules);
  if (Buffer.byteLength(csv, "utf8") > MAX_METADATA_IMPORT_CSV_BYTES) throw new MetadataImportValidationError("CSV 文件不能超过 512 KB");
  let parsed: ReturnType<typeof parseCsvRecords>;
  try { parsed = parseCsvRecords(csv, { strictColumns: true }); }
  catch (error) {
    const safeMessages = ["CSV 包含未闭合的引号", "CSV 表头不能为空", "CSV 表头不能重复", "CSV 引号位置不合法", "CSV 数据列数必须与表头一致"];
    throw new MetadataImportValidationError(error instanceof Error && safeMessages.includes(error.message) ? error.message : "CSV 格式不正确");
  }
  const rows = parsed.records.map(({ values }) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()])));
  if (rows.length === 0 || rows.length > MAX_METADATA_IMPORT_ROWS) throw new MetadataImportValidationError("每批须包含 1 至 200 条数据");
  const knownHeaders = new Set(Object.keys(JOURNAL_SOURCE_FIELD_MAPPING));
  if (parsed.headers.some((key) => !knownHeaders.has(key))) throw new MetadataImportValidationError("CSV 包含不支持的字段，请使用期刊导入模板");

  const base = buildJournalImportPlan(rows, parsed.records.map((record) => record.line));
  const errors = new Map<number, JournalImportError>(base.errors.map((error) => [error.line, { ...error, fields: [...error.fields] }]));
  const reject = (line: number, fields: string[], message: string) => {
    const previous = errors.get(line);
    errors.set(line, { line, fields: [...new Set([...(previous?.fields ?? []), ...fields])], message: previous ? `${previous.message}；${message}` : message });
  };
  const groups = new Map<string, number[]>();
  for (const [index, row] of rows.entries()) {
    const line = parsed.records[index]!.line;
    if (row.name && row.subject) {
      const key = businessKey(row.name, row.subject);
      groups.set(key, [...(groups.get(key) ?? []), line]);
    }
  }
  let duplicateRows = 0;
  for (const lines of groups.values()) {
    if (lines.length < 2) continue;
    duplicateRows += lines.length;
    for (const line of lines) reject(line, ["name", "subject"], "本批名称和学科重复，请合并后重新校验");
  }
  for (const record of base.records) {
    const values = record.values as Record<string, unknown>;
    for (const field of rules.requiredFields) {
      if (values[field] === undefined) reject(record.line, [field], "未满足本批必填规则");
    }
    if (record.values.name.length > rules.maxNameLength) reject(record.line, ["name"], "名称超出本批长度上限");
    if (rules.allowedSubjects.length > 0 && !rules.allowedSubjects.includes(record.values.subject)) reject(record.line, ["subject"], "学科不在本批允许范围内");
    if (rules.validateIssn && record.values.issn && !validIssn(record.values.issn)) reject(record.line, ["issn"], "ISSN 格式或校验位不正确");
  }
  const records = base.records.filter((record) => !errors.has(record.line));
  return {
    schemaVersion: "journal-quality-v1", records, errors: [...errors.values()].sort((a, b) => a.line - b.line),
    summary: { inputRows: rows.length, validRows: records.length, invalidRows: errors.size, duplicateRows },
    trace: buildMetadataImportTrace(parsed.records, parsed.blankRecordsSkipped)
  };
}
