/**
 * Executable metadata contract for the two current academic content adapters.
 * The contract is intentionally versioned and closed: unknown source columns are
 * ignored, while required fields are reported before a record reaches storage.
 */

export const ACADEMIC_METADATA_SCHEMA_VERSION = "academic-metadata-v1";

export type MetadataFieldType = "string" | "integer" | "boolean" | "url" | "enum";

export interface MetadataFieldDefinition {
  key: string;
  label: string;
  type: MetadataFieldType;
  required: boolean;
  appliesTo?: readonly string[];
}

export interface MetadataValidationResult {
  valid: boolean;
  missing: string[];
  fields: Record<string, unknown>;
}

export const RESOURCE_METADATA_FIELDS: readonly MetadataFieldDefinition[] = [
  { key: "title", label: "标题", type: "string", required: true },
  { key: "subject", label: "学科", type: "string", required: true },
  { key: "resourceType", label: "资源类型", type: "enum", required: true },
  { key: "author", label: "作者/主讲人", type: "string", required: false },
  { key: "description", label: "内容简介", type: "string", required: false },
  { key: "sourceName", label: "来源机构", type: "string", required: false },
  { key: "url", label: "官方入口", type: "url", required: false },
  { key: "publicationYear", label: "年份", type: "integer", required: false },
  { key: "rightsStatus", label: "权利状态", type: "enum", required: true }
];

export const JOURNAL_METADATA_FIELDS: readonly MetadataFieldDefinition[] = [
  { key: "name", label: "中文名称", type: "string", required: true },
  { key: "englishName", label: "英文名称", type: "string", required: false },
  { key: "subject", label: "学科", type: "string", required: true },
  { key: "issn", label: "ISSN", type: "string", required: false },
  { key: "publisher", label: "出版机构", type: "string", required: false },
  { key: "publicationPeriod", label: "出版周期", type: "string", required: false },
  { key: "language", label: "语种", type: "string", required: false },
  { key: "description", label: "期刊简介", type: "string", required: false },
  { key: "isCore", label: "核心期刊", type: "boolean", required: false },
  { key: "url", label: "官方入口", type: "url", required: false },
  { key: "metadataSourceName", label: "来源名称", type: "string", required: false },
  { key: "metadataSourceUrl", label: "来源入口", type: "url", required: false }
];

export const JOURNAL_SOURCE_FIELD_MAPPING = Object.freeze({
  name: "name",
  english_name: "englishName",
  subject: "subject",
  issn: "issn",
  publisher: "publisher",
  publication_period: "publicationPeriod",
  language: "language",
  description: "description",
  is_core: "isCore",
  official_url: "url",
  url: "url",
  metadata_source_name: "metadataSourceName",
  source_name: "metadataSourceName",
  metadata_source_url: "metadataSourceUrl",
  source_url: "metadataSourceUrl"
} as const);

// Mirror subject_databases column limits; TEXT is also bounded in UTF-8 bytes.
export const JOURNAL_IMPORT_FIELD_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  name: 160, englishName: 255, subject: 40, issn: 40, publisher: 160,
  publicationPeriod: 80, language: 40, description: 30_000,
  url: 500, metadataSourceName: 160, metadataSourceUrl: 500
});

function normalized(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  return result || undefined;
}

function fieldValue(value: unknown, type: MetadataFieldType): unknown {
  if (type === "string" || type === "url" || type === "enum") return normalized(value);
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    if (typeof value === "string" && /^(1|true|yes)$/i.test(value.trim())) return true;
    if (typeof value === "string" && /^(0|false|no)$/i.test(value.trim())) return false;
    return undefined;
  }
  if (type === "integer") {
    const parsed = typeof value === "number" ? value : Number(normalized(value));
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function validateMetadataRecord(
  source: Record<string, unknown>,
  definitions: readonly MetadataFieldDefinition[],
  requiredKeys?: readonly string[]
): MetadataValidationResult {
  const fields: Record<string, unknown> = {};
  const missing: string[] = [];
  const required = new Set(requiredKeys ?? definitions.filter((field) => field.required).map((field) => field.key));
  for (const definition of definitions) {
    const value = fieldValue(source[definition.key], definition.type);
    if (value !== undefined) fields[definition.key] = value;
    if (required.has(definition.key) && value === undefined) missing.push(definition.key);
  }
  return { valid: missing.length === 0, missing, fields };
}

export function mapSourceFields(
  source: Record<string, unknown>,
  mapping: Record<string, string>
): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  for (const [sourceKey, targetKey] of Object.entries(mapping)) {
    if (sourceKey in source) mapped[targetKey] = source[sourceKey];
  }
  return mapped;
}

export function buildResourceMetadata(source: Record<string, unknown>) {
  const validation = validateMetadataRecord(source, RESOURCE_METADATA_FIELDS);
  return {
    schemaVersion: ACADEMIC_METADATA_SCHEMA_VERSION,
    model: "resource",
    adapter: "resource-admin-v1",
    fields: validation.fields,
    requiredFields: RESOURCE_METADATA_FIELDS.filter((field) => field.required).map((field) => field.key),
    valid: validation.valid,
    missingFields: validation.missing
  };
}
