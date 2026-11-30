import {
  JOURNAL_METADATA_FIELDS,
  JOURNAL_IMPORT_FIELD_LIMITS,
  JOURNAL_SOURCE_FIELD_MAPPING,
  validateMetadataRecord
} from "./academic-metadata.js";
import { validateHttpUrl } from "./open-academic.js";

export const JOURNAL_IMPORT_HEADERS = [
  "name", "english_name", "subject", "issn", "publisher", "publication_period", "language", "description", "is_core",
  "official_url", "metadata_source_name", "metadata_source_url"
] as const;

export type JournalImportError = { line: number; fields: string[]; message: string };
export type JournalImportRecord = {
  line: number;
  key: { name: string; subject: string };
  values: {
    name: string;
    englishName?: string;
    subject: string;
    issn?: string;
    publisher?: string;
    publicationPeriod?: string;
    language?: string;
    description?: string;
    isCore?: boolean;
    url?: string;
    metadataSourceName?: string;
    metadataSourceUrl?: string;
  };
};

export function buildJournalImportPlan(rows: Record<string, string>[], recordLines?: readonly number[]) {
  const records: JournalImportRecord[] = [];
  const errors: JournalImportError[] = [];
  for (const [index, row] of rows.entries()) {
    const line = recordLines?.[index] ?? index + 2;
    const mapped: Record<string, string> = {};
    const sourceKeys: Record<string, string> = {};
    const fields = new Set<string>();
    const messages = new Set<string>();
    const reject = (field: string, message: string) => { fields.add(field); messages.add(message); };
    for (const [sourceKey, targetKey] of Object.entries(JOURNAL_SOURCE_FIELD_MAPPING)) {
      const value = row[sourceKey]?.trim();
      // Missing and empty optional cells are not deletion commands.
      if (!value) continue;
      const limit = JOURNAL_IMPORT_FIELD_LIMITS[targetKey];
      if ((limit !== undefined && value.length > limit) || (targetKey === "description" && Buffer.byteLength(value, "utf8") > 65_535)) {
        reject(sourceKey, "字段超出允许长度");
      }
      if (targetKey === "url" || targetKey === "metadataSourceUrl") {
        const safeUrl = validateHttpUrl(value);
        if (!safeUrl || new URL(safeUrl).protocol !== "https:") reject(sourceKey, "必须使用 HTTPS URL 且不得包含用户凭据");
      }
      if (targetKey === "isCore" && !/^(1|0|true|false|yes|no)$/i.test(value)) {
        reject(sourceKey, "布尔值仅支持 1/0、true/false、yes/no");
      }
      if (mapped[targetKey] !== undefined && mapped[targetKey] !== value) {
        reject(sourceKeys[targetKey]!, "同一字段的非空别名值冲突");
        reject(sourceKey, "同一字段的非空别名值冲突");
      }
      mapped[targetKey] = value;
      sourceKeys[targetKey] = sourceKey;
    }
    const normalized = validateMetadataRecord(mapped, JOURNAL_METADATA_FIELDS, ["name", "subject"]);
    for (const field of normalized.missing) reject(field, "缺少必填字段");
    if (fields.size > 0) {
      errors.push({ line, fields: [...fields], message: [...messages].join("；") });
      continue;
    }
    const values = normalized.fields as JournalImportRecord["values"];
    records.push({ line, key: { name: values.name, subject: values.subject }, values });
  }
  return { records, invalidRows: errors.length, errors };
}
