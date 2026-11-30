import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION = "open-academic-snapshot.v1";
export const OPEN_ACADEMIC_SUBJECT_CONFIG_VERSION = "openalex-subject-crosswalk.v1";
export const OPENALEX_PROVIDER = "OpenAlex";
export const OPENALEX_BASE_URL = "https://api.openalex.org";
export const OPENALEX_METADATA_LICENSE = {
  id: "CC0-1.0",
  url: "https://creativecommons.org/publicdomain/zero/1.0/",
  appliesTo: "metadata" as const,
  note: "Metadata only. Abstract text and full-text content are intentionally not requested or stored."
};

export type AcademicSubject =
  | "哲学" | "经济学" | "法学" | "教育学" | "文学" | "历史学" | "理学"
  | "工学" | "农学" | "医学" | "管理学" | "艺术学" | "交叉学科";

export interface OpenAcademicSubjectConfig {
  subject: AcademicSubject;
  slug: string;
  search: string;
  /** OpenAlex Field IDs. Empty means that the search expression is the only provider-side classifier. */
  fieldIds: readonly number[];
}

// OpenAlex fields are broader than China's 13 disciplinary categories. Search expressions therefore
// narrow humanities and social-science fields, while the stored subject-config version keeps the
// crosswalk auditable and replaceable. A record is never claimed to belong to a subject without this query evidence.
export const OPEN_ACADEMIC_SUBJECTS: readonly OpenAcademicSubjectConfig[] = [
  { subject: "哲学", slug: "philosophy", fieldIds: [12], search: 'philosophy OR ethics OR logic OR metaphysics OR epistemology' },
  { subject: "经济学", slug: "economics", fieldIds: [20], search: 'economics OR econometrics OR finance' },
  { subject: "法学", slug: "law", fieldIds: [33], search: 'law OR jurisprudence OR legal studies' },
  { subject: "教育学", slug: "education", fieldIds: [33], search: 'education OR pedagogy OR curriculum OR teaching' },
  { subject: "文学", slug: "literature", fieldIds: [12], search: 'literature OR literary OR poetics OR philology' },
  { subject: "历史学", slug: "history", fieldIds: [12], search: 'history OR historiography OR archaeology' },
  { subject: "理学", slug: "natural-sciences", fieldIds: [11, 13, 16, 19, 23, 24, 26, 31], search: 'science OR mathematics OR physics OR chemistry OR biology OR geology' },
  { subject: "工学", slug: "engineering", fieldIds: [15, 17, 18, 21, 22, 25], search: 'engineering OR technology OR computer science OR materials science' },
  { subject: "农学", slug: "agriculture", fieldIds: [11, 34], search: 'agriculture OR agronomy OR forestry OR veterinary OR food science' },
  { subject: "医学", slug: "medicine", fieldIds: [27, 28, 29, 30, 32, 35, 36], search: 'medicine OR clinical OR nursing OR public health OR pharmacology' },
  { subject: "管理学", slug: "management", fieldIds: [14, 18], search: 'management OR business OR accounting OR operations research' },
  { subject: "艺术学", slug: "arts", fieldIds: [12], search: 'art OR music OR design OR film OR architecture' },
  { subject: "交叉学科", slug: "interdisciplinary", fieldIds: [], search: 'interdisciplinary OR multidisciplinary OR transdisciplinary OR digital humanities OR bioinformatics' }
] as const;

export const OPENALEX_SELECTED_FIELDS = [
  "id", "doi", "ids", "title", "display_name", "publication_year", "publication_date", "type", "language",
  "authorships", "primary_location", "open_access", "primary_topic", "topics", "keywords", "cited_by_count",
  "referenced_works_count", "is_retracted", "created_date", "updated_date"
] as const;

export interface OpenAcademicAuthor {
  id: string;
  displayName?: string;
  orcid?: string;
}

export interface OpenAcademicInstitution {
  id: string;
  displayName?: string;
  ror?: string;
  countryCode?: string;
}

export interface OpenAcademicAuthorship {
  author: OpenAcademicAuthor;
  authorPosition?: string;
  isCorresponding?: boolean;
  institutions?: OpenAcademicInstitution[];
  rawAuthorName?: string;
  rawAffiliationStrings?: string[];
}

export interface OpenAcademicTopic {
  id: string;
  displayName?: string;
  score?: number;
  subfield?: { id?: string; displayName?: string };
  field?: { id?: string; displayName?: string };
  domain?: { id?: string; displayName?: string };
}

export interface OpenAcademicWork {
  providerRecordId: string;
  doi?: string;
  externalIds?: Record<string, string>;
  title?: string;
  displayName?: string;
  publicationYear?: number;
  publicationDate?: string;
  type?: string;
  language?: string;
  authorships?: OpenAcademicAuthorship[];
  primaryLocation?: {
    landingPageUrl?: string;
    pdfUrl?: string;
    license?: string;
    version?: string;
    isOa?: boolean;
    source?: { id?: string; displayName?: string; issnL?: string; issn?: string[]; type?: string };
  };
  openAccess?: { isOa?: boolean; oaStatus?: string; anyRepositoryHasFulltext?: boolean };
  primaryTopic?: OpenAcademicTopic;
  topics?: OpenAcademicTopic[];
  keywords?: Array<{ id: string; displayName?: string; score?: number }>;
  citedByCount?: number;
  referencedWorksCount?: number;
  isRetracted?: boolean;
  createdDate?: string;
  updatedDate?: string;
}

export interface OpenAcademicValidationIssue {
  recordIndex: number;
  field: string;
  code: "invalid_record" | "invalid_id" | "invalid_doi" | "invalid_url" | "invalid_external_id" | "invalid_date";
  message: string;
}

export interface OpenAcademicSnapshot {
  schemaVersion: typeof OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION;
  provider: typeof OPENALEX_PROVIDER;
  providerBaseUrl: typeof OPENALEX_BASE_URL;
  license: typeof OPENALEX_METADATA_LICENSE;
  query: {
    subject: AcademicSubject;
    subjectSlug: string;
    subjectConfigVersion: typeof OPEN_ACADEMIC_SUBJECT_CONFIG_VERSION;
    search: string;
    filter?: string;
    cursor: string;
    perPage: number;
    selectedFields: readonly string[];
    authentication: "api_key" | "mailto";
    requestUrl: string;
  };
  fetchedAt: string;
  response: {
    totalResults?: number;
    resultCount: number;
    nextCursor?: string;
    requestId?: string;
    rateLimit?: { limit?: string; remaining?: string; reset?: string };
  };
  validation: {
    receivedRecords: number;
    acceptedRecords: number;
    rejectedRecords: number;
    issues: OpenAcademicValidationIssue[];
  };
  records: OpenAcademicWork[];
  contentSha256: string;
  snapshotId: string;
}

export interface OpenAlexClientOptions {
  apiKey?: string;
  mailto?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => Date;
  random?: () => number;
  userAgent?: string;
}

interface OpenAlexPagePayload {
  meta?: { count?: unknown; next_cursor?: unknown };
  results?: unknown;
}

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.map(text).filter((item): item is string => Boolean(item));
  return values.length ? values : undefined;
}

function assignDefined<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

export function validateHttpUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw || raw.length > 2_048 || /[\u0000-\u001f\u007f\s]/.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function validateOpenAlexId(value: unknown, kind: "W" | "A" | "I" | "S" | "T"): string | undefined {
  const raw = text(value);
  return raw && new RegExp(`^https://openalex\\.org/${kind}\\d+$`).test(raw) ? raw : undefined;
}

export function normalizeDoi(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  let candidate = raw.replace(/^doi:\s*/i, "").replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  try { candidate = decodeURIComponent(candidate); } catch { return undefined; }
  candidate = candidate.trim().replace(/[\s.,;:]+$/g, "").toLowerCase();
  if (!/^10\.\d{4,9}\/[\x21-\x7e]+$/.test(candidate) || /[<>"{}|\\^`]/.test(candidate)) return undefined;
  return candidate;
}

export function normalizeOrcid(value: unknown): string | undefined {
  const raw = text(value)?.replace(/^https?:\/\/orcid\.org\//i, "").toUpperCase();
  if (!raw || !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(raw)) return undefined;
  const digits = raw.replace(/-/g, "");
  let total = 0;
  for (const digit of digits.slice(0, 15)) total = (total + Number(digit)) * 2;
  const remainder = (12 - (total % 11)) % 11;
  const expected = remainder === 10 ? "X" : String(remainder);
  return digits[15] === expected ? `https://orcid.org/${raw}` : undefined;
}

function normalizeDate(value: unknown, dateTime: boolean): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  if (!dateTime && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  if (Number.isNaN(Date.parse(raw))) return undefined;
  return raw;
}

function normalizeHierarchyPart(value: unknown, kind: "domain" | "field" | "subfield"): { id?: string; displayName?: string } | undefined {
  const source = record(value);
  if (!source) return undefined;
  const idText = text(source.id);
  const id = idText && (/^https:\/\/openalex\.org\/[A-Za-z]?\d+$/.test(idText) || /^\d+$/.test(idText)) ? idText : undefined;
  const normalized: { id?: string; displayName?: string } = {};
  assignDefined(normalized, "id", id);
  assignDefined(normalized, "displayName", text(source.display_name));
  return Object.keys(normalized).length ? normalized : undefined;
}

function normalizeTopic(value: unknown): OpenAcademicTopic | undefined {
  const source = record(value);
  const id = validateOpenAlexId(source?.id, "T");
  if (!source || !id) return undefined;
  const normalized: OpenAcademicTopic = { id };
  assignDefined(normalized, "displayName", text(source.display_name));
  assignDefined(normalized, "score", finiteNumber(source.score));
  assignDefined(normalized, "subfield", normalizeHierarchyPart(source.subfield, "subfield"));
  assignDefined(normalized, "field", normalizeHierarchyPart(source.field, "field"));
  assignDefined(normalized, "domain", normalizeHierarchyPart(source.domain, "domain"));
  return normalized;
}

function normalizeInstitution(value: unknown): OpenAcademicInstitution | undefined {
  const source = record(value);
  const id = validateOpenAlexId(source?.id, "I");
  if (!source || !id) return undefined;
  const normalized: OpenAcademicInstitution = { id };
  assignDefined(normalized, "displayName", text(source.display_name));
  const ror = validateHttpUrl(source.ror);
  if (ror && /^https:\/\/ror\.org\/0[a-z0-9]{8}\/?$/i.test(ror)) normalized.ror = ror.replace(/\/$/, "");
  const countryCode = text(source.country_code)?.toUpperCase();
  if (countryCode && /^[A-Z]{2}$/.test(countryCode)) normalized.countryCode = countryCode;
  return normalized;
}

function normalizeAuthorship(value: unknown): OpenAcademicAuthorship | undefined {
  const source = record(value);
  const authorSource = record(source?.author);
  const id = validateOpenAlexId(authorSource?.id, "A");
  if (!source || !authorSource || !id) return undefined;
  const author: OpenAcademicAuthor = { id };
  assignDefined(author, "displayName", text(authorSource.display_name));
  assignDefined(author, "orcid", normalizeOrcid(authorSource.orcid));
  const normalized: OpenAcademicAuthorship = { author };
  assignDefined(normalized, "authorPosition", text(source.author_position));
  assignDefined(normalized, "isCorresponding", bool(source.is_corresponding));
  assignDefined(normalized, "rawAuthorName", text(source.raw_author_name));
  assignDefined(normalized, "rawAffiliationStrings", stringArray(source.raw_affiliation_strings));
  if (Array.isArray(source.institutions)) {
    const institutions = source.institutions.map(normalizeInstitution).filter((item): item is OpenAcademicInstitution => Boolean(item));
    if (institutions.length) normalized.institutions = institutions;
  }
  return normalized;
}

function normalizePrimaryLocation(value: unknown, issues: OpenAcademicValidationIssue[], recordIndex: number): OpenAcademicWork["primaryLocation"] | undefined {
  const source = record(value);
  if (!source) return undefined;
  const normalized: NonNullable<OpenAcademicWork["primaryLocation"]> = {};
  for (const [rawField, outputField] of [["landing_page_url", "landingPageUrl"], ["pdf_url", "pdfUrl"]] as const) {
    const raw = text(source[rawField]);
    const url = validateHttpUrl(raw);
    if (raw && !url) issues.push({ recordIndex, field: `primary_location.${rawField}`, code: "invalid_url", message: "Provider URL is not a valid credential-free HTTP(S) URL" });
    assignDefined(normalized, outputField, url);
  }
  assignDefined(normalized, "license", text(source.license));
  assignDefined(normalized, "version", text(source.version));
  assignDefined(normalized, "isOa", bool(source.is_oa));
  const rawSource = record(source.source);
  if (rawSource) {
    const sourceMetadata: NonNullable<NonNullable<OpenAcademicWork["primaryLocation"]>["source"]> = {};
    assignDefined(sourceMetadata, "id", validateOpenAlexId(rawSource.id, "S"));
    assignDefined(sourceMetadata, "displayName", text(rawSource.display_name));
    const issnL = text(rawSource.issn_l)?.toUpperCase();
    if (issnL && /^\d{4}-\d{3}[\dX]$/.test(issnL)) sourceMetadata.issnL = issnL;
    const issn = stringArray(rawSource.issn)?.map((item) => item.toUpperCase()).filter((item) => /^\d{4}-\d{3}[\dX]$/.test(item));
    if (issn?.length) sourceMetadata.issn = issn;
    assignDefined(sourceMetadata, "type", text(rawSource.type));
    if (Object.keys(sourceMetadata).length) normalized.source = sourceMetadata;
  }
  return Object.keys(normalized).length ? normalized : undefined;
}

function normalizeExternalIds(
  value: unknown,
  issues: OpenAcademicValidationIssue[],
  recordIndex: number,
  providerRecordId: string,
  canonicalDoi?: string
): Record<string, string> | undefined {
  const source = record(value);
  if (!source) return undefined;
  const normalized: Record<string, string> = {};
  const rawOpenAlex = text(source.openalex);
  const openalex = validateOpenAlexId(source.openalex, "W");
  if (openalex === providerRecordId) normalized.openalex = openalex;
  else if (rawOpenAlex) issues.push({ recordIndex, field: "ids.openalex", code: "invalid_external_id", message: "External OpenAlex ID is invalid or conflicts with the work ID" });
  const rawDoi = text(source.doi);
  const doi = normalizeDoi(source.doi);
  if (doi && (!canonicalDoi || doi === canonicalDoi)) normalized.doi = doi;
  else if (rawDoi) issues.push({ recordIndex, field: "ids.doi", code: "invalid_doi", message: "External DOI is invalid or conflicts with the canonical DOI" });
  for (const key of ["pmid", "pmcid"]) {
    const raw = text(source[key]);
    if (!raw) continue;
    const url = validateHttpUrl(raw);
    if (url) normalized[key] = url;
    else issues.push({ recordIndex, field: `ids.${key}`, code: "invalid_external_id", message: `Invalid ${key.toUpperCase()} URL` });
  }
  const mag = source.mag;
  if (typeof mag === "number" && Number.isSafeInteger(mag) && mag >= 0) normalized.mag = String(mag);
  else if (typeof mag === "string" && /^\d+$/.test(mag)) normalized.mag = mag;
  return Object.keys(normalized).length ? normalized : undefined;
}

export function normalizeOpenAlexWork(value: unknown, recordIndex = 0): { work?: OpenAcademicWork; issues: OpenAcademicValidationIssue[] } {
  const issues: OpenAcademicValidationIssue[] = [];
  const source = record(value);
  if (!source) return { issues: [{ recordIndex, field: "$", code: "invalid_record", message: "Work record must be an object" }] };
  const providerRecordId = validateOpenAlexId(source.id, "W");
  if (!providerRecordId) return { issues: [{ recordIndex, field: "id", code: "invalid_id", message: "Work ID must be an OpenAlex W identifier" }] };
  const work: OpenAcademicWork = { providerRecordId };
  const rawDoi = text(source.doi);
  const doi = normalizeDoi(rawDoi);
  if (rawDoi && !doi) issues.push({ recordIndex, field: "doi", code: "invalid_doi", message: "Provider DOI failed canonical DOI validation" });
  assignDefined(work, "doi", doi);
  assignDefined(work, "externalIds", normalizeExternalIds(source.ids, issues, recordIndex, providerRecordId, doi));
  assignDefined(work, "title", text(source.title));
  assignDefined(work, "displayName", text(source.display_name));
  assignDefined(work, "publicationYear", integer(source.publication_year));
  const publicationDate = normalizeDate(source.publication_date, false);
  if (text(source.publication_date) && !publicationDate) issues.push({ recordIndex, field: "publication_date", code: "invalid_date", message: "Invalid publication date" });
  assignDefined(work, "publicationDate", publicationDate);
  assignDefined(work, "type", text(source.type));
  assignDefined(work, "language", text(source.language));
  if (Array.isArray(source.authorships)) {
    const authorships = source.authorships.map(normalizeAuthorship).filter((item): item is OpenAcademicAuthorship => Boolean(item));
    if (authorships.length) work.authorships = authorships;
  }
  assignDefined(work, "primaryLocation", normalizePrimaryLocation(source.primary_location, issues, recordIndex));
  const openAccessSource = record(source.open_access);
  if (openAccessSource) {
    const openAccess: NonNullable<OpenAcademicWork["openAccess"]> = {};
    assignDefined(openAccess, "isOa", bool(openAccessSource.is_oa));
    assignDefined(openAccess, "oaStatus", text(openAccessSource.oa_status));
    assignDefined(openAccess, "anyRepositoryHasFulltext", bool(openAccessSource.any_repository_has_fulltext));
    if (Object.keys(openAccess).length) work.openAccess = openAccess;
  }
  assignDefined(work, "primaryTopic", normalizeTopic(source.primary_topic));
  if (Array.isArray(source.topics)) {
    const topics = source.topics.map(normalizeTopic).filter((item): item is OpenAcademicTopic => Boolean(item)).sort((a, b) => a.id.localeCompare(b.id));
    if (topics.length) work.topics = topics;
  }
  if (Array.isArray(source.keywords)) {
    const keywords = source.keywords.flatMap((item) => {
      const raw = record(item);
      const id = text(raw?.id);
      if (!raw || !id || !/^https:\/\/openalex\.org\/keywords\/[^\s]+$/.test(id)) return [];
      const keyword: { id: string; displayName?: string; score?: number } = { id };
      assignDefined(keyword, "displayName", text(raw.display_name));
      assignDefined(keyword, "score", finiteNumber(raw.score));
      return [keyword];
    }).sort((a, b) => a.id.localeCompare(b.id));
    if (keywords.length) work.keywords = keywords;
  }
  assignDefined(work, "citedByCount", integer(source.cited_by_count));
  assignDefined(work, "referencedWorksCount", integer(source.referenced_works_count));
  assignDefined(work, "isRetracted", bool(source.is_retracted));
  const createdDate = normalizeDate(source.created_date, false);
  if (text(source.created_date) && !createdDate) issues.push({ recordIndex, field: "created_date", code: "invalid_date", message: "Invalid created date" });
  assignDefined(work, "createdDate", createdDate);
  const updatedDate = normalizeDate(source.updated_date, true);
  if (text(source.updated_date) && !updatedDate) issues.push({ recordIndex, field: "updated_date", code: "invalid_date", message: "Invalid updated date" });
  assignDefined(work, "updatedDate", updatedDate);
  return { work, issues };
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

/**
 * Compute the identity hash while excluding observation-only transport fields.
 * The importer uses the same rule so a changed record cannot keep the old hash.
 */
export function openAcademicContentSha256(snapshot: Pick<OpenAcademicSnapshot, "schemaVersion" | "provider" | "providerBaseUrl" | "license" | "query" | "response" | "validation" | "records">): string {
  return sha256({
    schemaVersion: snapshot.schemaVersion,
    provider: snapshot.provider,
    providerBaseUrl: snapshot.providerBaseUrl,
    license: snapshot.license,
    query: snapshot.query,
    response: {
      totalResults: snapshot.response.totalResults,
      resultCount: snapshot.response.resultCount,
      nextCursor: snapshot.response.nextCursor
    },
    validation: snapshot.validation,
    records: snapshot.records
  });
}

function subjectFilter(config: OpenAcademicSubjectConfig): string | undefined {
  return config.fieldIds.length ? `primary_topic.field.id:${config.fieldIds.join("|")}` : undefined;
}

function validatedPerPage(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new Error("perPage must be an integer from 1 to 100");
  return value;
}

function validateMailto(value: string | undefined): string | undefined {
  const candidate = value?.trim();
  if (!candidate) return undefined;
  if (candidate.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) throw new Error("OPENALEX_MAILTO must be a valid contact email");
  return candidate;
}

function sanitizedRequestUrl(url: URL): string {
  const copy = new URL(url);
  if (copy.searchParams.has("api_key")) copy.searchParams.set("api_key", "REDACTED");
  if (copy.searchParams.has("mailto")) copy.searchParams.set("mailto", "redacted@example.invalid");
  return copy.toString();
}

export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

export class OpenAcademicFetchError extends Error {
  constructor(message: string, public readonly status?: number, public readonly retryable = false) {
    super(message);
    this.name = "OpenAcademicFetchError";
  }
}

export class OpenAlexClient {
  private readonly apiKey?: string;
  private readonly mailto?: string;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly userAgent: string;
  private lastRequestAt = Number.NEGATIVE_INFINITY;

  constructor(options: OpenAlexClientOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.mailto = validateMailto(options.mailto);
    if (!this.apiKey && !this.mailto) throw new Error("OpenAlex requires OPENALEX_API_KEY or an OPENALEX_MAILTO polite-pool contact");
    this.minIntervalMs = options.minIntervalMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxAttempts = options.maxAttempts ?? 4;
    if (!Number.isFinite(this.minIntervalMs) || this.minIntervalMs < 0) throw new Error("minIntervalMs must be non-negative");
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1) throw new Error("timeoutMs must be positive");
    if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > 10) throw new Error("maxAttempts must be an integer from 1 to 10");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)));
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
    this.userAgent = options.userAgent ?? "university-library-subject-agent/1.0 (OpenAlex metadata fetcher)";
  }

  buildPageUrl(config: OpenAcademicSubjectConfig, cursor = "*", perPage = 100): URL {
    validatedPerPage(perPage);
    if (!cursor.trim()) throw new Error("cursor must not be empty");
    const url = new URL("/works", OPENALEX_BASE_URL);
    url.searchParams.set("search", config.search);
    const filter = subjectFilter(config);
    if (filter) url.searchParams.set("filter", filter);
    url.searchParams.set("select", OPENALEX_SELECTED_FIELDS.join(","));
    url.searchParams.set("per_page", String(perPage));
    url.searchParams.set("cursor", cursor);
    if (this.apiKey) url.searchParams.set("api_key", this.apiKey);
    else if (this.mailto) url.searchParams.set("mailto", this.mailto);
    return url;
  }

  async fetchPage(config: OpenAcademicSubjectConfig, cursor = "*", perPage = 100): Promise<OpenAcademicSnapshot> {
    const url = this.buildPageUrl(config, cursor, perPage);
    let lastError: unknown;
    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      const elapsed = this.now().getTime() - this.lastRequestAt;
      if (Number.isFinite(elapsed) && elapsed < this.minIntervalMs) await this.sleep(this.minIntervalMs - elapsed);
      this.lastRequestAt = this.now().getTime();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(url, {
          signal: controller.signal,
          headers: { accept: "application/json", "user-agent": this.userAgent }
        });
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          const detail = (await response.text()).slice(0, 240);
          const error = new OpenAcademicFetchError(`OpenAlex returned ${response.status}${detail ? `: ${detail}` : ""}`, response.status, retryable);
          if (!retryable || attempt === this.maxAttempts - 1) throw error;
          const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.now().getTime());
          await this.sleep(retryAfter ?? this.backoff(attempt));
          lastError = error;
          continue;
        }
        const payload = await response.json() as OpenAlexPagePayload;
        return buildOpenAcademicSnapshot({
          config,
          cursor,
          perPage,
          requestUrl: sanitizedRequestUrl(url),
          authentication: this.apiKey ? "api_key" : "mailto",
          payload,
          headers: response.headers,
          fetchedAt: this.now().toISOString()
        });
      } catch (error) {
        const explicitlyNonRetryable = error instanceof OpenAcademicFetchError && !error.retryable;
        if (explicitlyNonRetryable || attempt === this.maxAttempts - 1) throw error;
        lastError = error;
        await this.sleep(this.backoff(attempt));
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError instanceof Error ? lastError : new OpenAcademicFetchError("OpenAlex request failed after retries", undefined, true);
  }

  private backoff(attempt: number): number {
    return Math.round(500 * (2 ** attempt) + this.random() * 250);
  }
}

export function buildOpenAcademicSnapshot(input: {
  config: OpenAcademicSubjectConfig;
  cursor: string;
  perPage: number;
  requestUrl: string;
  authentication: "api_key" | "mailto";
  payload: OpenAlexPagePayload;
  headers?: Headers;
  fetchedAt: string;
}): OpenAcademicSnapshot {
  const requestUrl = new URL(input.requestUrl);
  if (requestUrl.origin !== OPENALEX_BASE_URL || requestUrl.pathname !== "/works") {
    throw new Error("requestUrl must target the OpenAlex /works endpoint");
  }
  const results = Array.isArray(input.payload.results) ? input.payload.results : undefined;
  if (!results) throw new OpenAcademicFetchError("OpenAlex response omitted the results array", 200, true);
  const records: OpenAcademicWork[] = [];
  const issues: OpenAcademicValidationIssue[] = [];
  for (const [recordIndex, raw] of results.entries()) {
    const normalized = normalizeOpenAlexWork(raw, recordIndex);
    issues.push(...normalized.issues);
    if (normalized.work) records.push(normalized.work);
  }
  records.sort((a, b) => a.providerRecordId.localeCompare(b.providerRecordId));
  const meta = record(input.payload.meta);
  const totalResults = integer(meta?.count);
  const nextCursor = text(meta?.next_cursor);
  const filter = subjectFilter(input.config);
  const response: OpenAcademicSnapshot["response"] = { resultCount: records.length };
  assignDefined(response, "totalResults", totalResults);
  assignDefined(response, "nextCursor", nextCursor);
  assignDefined(response, "requestId", input.headers?.get("x-request-id") ?? undefined);
  const rateLimit: NonNullable<OpenAcademicSnapshot["response"]["rateLimit"]> = {};
  assignDefined(rateLimit, "limit", input.headers?.get("x-ratelimit-limit") ?? undefined);
  assignDefined(rateLimit, "remaining", input.headers?.get("x-ratelimit-remaining") ?? undefined);
  assignDefined(rateLimit, "reset", input.headers?.get("x-ratelimit-reset") ?? undefined);
  if (Object.keys(rateLimit).length) response.rateLimit = rateLimit;
  const base = {
    schemaVersion: OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION,
    provider: OPENALEX_PROVIDER,
    providerBaseUrl: OPENALEX_BASE_URL,
    license: OPENALEX_METADATA_LICENSE,
    query: {
      subject: input.config.subject,
      subjectSlug: input.config.slug,
      subjectConfigVersion: OPEN_ACADEMIC_SUBJECT_CONFIG_VERSION,
      search: input.config.search,
      ...(filter ? { filter } : {}),
      cursor: input.cursor,
      perPage: validatedPerPage(input.perPage),
      selectedFields: OPENALEX_SELECTED_FIELDS,
      authentication: input.authentication,
      requestUrl: sanitizedRequestUrl(requestUrl)
    },
    response,
    validation: {
      receivedRecords: results.length,
      acceptedRecords: records.length,
      rejectedRecords: results.length - records.length,
      issues
    },
    records
  } as const;
  // Volatile transport diagnostics and observation time stay in the snapshot for operations,
  // but do not change the identity of an otherwise identical provider page.
  const contentSha256 = openAcademicContentSha256(base);
  return { ...base, fetchedAt: input.fetchedAt, contentSha256, snapshotId: `sha256:${contentSha256}` };
}

export function serializeOpenAcademicSnapshot(snapshot: OpenAcademicSnapshot): string {
  return `${stableJson(snapshot)}\n`;
}

export function writeOpenAcademicSnapshot(outputRoot: string, snapshot: OpenAcademicSnapshot, pageNumber: number): string {
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) throw new Error("pageNumber must be a positive integer");
  const directory = resolve(outputRoot, snapshot.query.subjectSlug);
  mkdirSync(directory, { recursive: true });
  const file = resolve(directory, `page-${String(pageNumber).padStart(5, "0")}-${snapshot.contentSha256.slice(0, 16)}.json`);
  const serialized = serializeOpenAcademicSnapshot(snapshot);
  if (existsSync(file)) {
    const existing = JSON.parse(readFileSync(file, "utf8")) as Partial<OpenAcademicSnapshot>;
    if (existing.contentSha256 !== snapshot.contentSha256) throw new Error(`Content-addressed snapshot collision: ${file}`);
    return file;
  }
  const temporary = `${file}.tmp-${process.pid}`;
  mkdirSync(dirname(temporary), { recursive: true });
  writeFileSync(temporary, serialized, { encoding: "utf8", flag: "wx" });
  renameSync(temporary, file);
  return file;
}
