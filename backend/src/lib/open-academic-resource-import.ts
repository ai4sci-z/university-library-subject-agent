import { z } from "zod";
import {
  OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION,
  OPEN_ACADEMIC_SUBJECTS,
  OPENALEX_METADATA_LICENSE,
  OPENALEX_PROVIDER,
  normalizeDoi,
  openAcademicContentSha256,
  type AcademicSubject,
  type OpenAcademicSnapshot,
  type OpenAcademicWork,
  validateHttpUrl,
  validateOpenAlexId
} from "./open-academic.js";
import { buildResourceMetadata } from "./academic-metadata.js";

export const OPEN_ACADEMIC_RESOURCE_IMPORT_VERSION = "open-academic-resource-import.v1";

const optionalText = z.string().optional();
const topicSchema = z.object({ id: z.string(), displayName: optionalText });
// Parse every consumed nested field and discard extra provider fields before persistence.
const importWorkSchema = z.object({
  providerRecordId: z.string().refine((value) => Boolean(validateOpenAlexId(value, "W"))),
  displayName: optionalText,
  title: optionalText,
  doi: optionalText,
  externalIds: z.record(z.string(), z.string()).optional(),
  publicationYear: z.number().int().optional(),
  citedByCount: z.number().int().optional(),
  authorships: z.array(z.object({
    rawAuthorName: optionalText,
    author: z.object({ id: z.string(), displayName: optionalText })
  })).optional(),
  primaryLocation: z.object({
    landingPageUrl: optionalText,
    license: optionalText,
    version: optionalText,
    isOa: z.boolean().optional(),
    source: z.object({ id: z.string().optional(), displayName: optionalText, issnL: optionalText,
      issn: z.array(z.string()).optional(), type: optionalText }).optional()
  }).optional(),
  openAccess: z.object({ isOa: z.boolean().optional(), oaStatus: optionalText,
    anyRepositoryHasFulltext: z.boolean().optional() }).optional(),
  primaryTopic: topicSchema.optional(),
  topics: z.array(topicSchema).optional(),
  keywords: z.array(topicSchema).optional()
});

export interface OpenAcademicResourceCandidate {
  title: string;
  resourceType: "paper";
  subject: AcademicSubject;
  author: string | null;
  description: string | null;
  url: string;
  sourceName: string;
  doi: string | null;
  tags: string[];
  publicationYear: number | null;
  citations: number;
  status: "published";
  rightsStatus: "official_link_only";
  verifiedAt: Date | null;
  metadata: Record<string, unknown>;
  externalProvider: typeof OPENALEX_PROVIDER;
  externalRecordId: string;
  externalSnapshotHash: string;
  externalRetrievedAt: Date;
}

export interface OpenAcademicImportIssue {
  providerRecordId?: string;
  code: "invalid_snapshot" | "missing_title" | "invalid_record";
  message: string;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  const normalized = text(value);
  return normalized && normalized.length <= maxLength ? normalized : undefined;
}

function authorLabel(work: OpenAcademicWork): string | null {
  const names = (work.authorships ?? []).map((authorship) =>
    text(authorship.rawAuthorName) ?? text(authorship.author.displayName)
  ).filter((name): name is string => Boolean(name)).filter((name, index, all) => all.indexOf(name) === index);
  if (!names.length) return null;
  const visible = names.slice(0, 8).join("、");
  const label = names.length > 8 ? `${visible}等` : visible;
  return label.length > 160 ? `${label.slice(0, 159)}等` : label;
}

function tagsFor(work: OpenAcademicWork): string[] {
  const values = [
    ...(work.keywords ?? []).map((keyword) => keyword.displayName),
    ...(work.topics ?? []).map((topic) => topic.displayName),
    work.primaryTopic?.displayName
  ].map((value) => text(value)).filter((value): value is string => Boolean(value));
  return [...new Set(values)].slice(0, 30);
}

function safePublicationYear(value: number | undefined): number | null {
  return value && Number.isSafeInteger(value) && value >= 1000 && value <= 2100 ? value : null;
}

function safeCitations(value: number | undefined): number {
  return value && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : 0;
}

function snapshotDate(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Snapshot fetchedAt must be a valid date");
  return date;
}

export function mapOpenAcademicWorkToResource(
  work: OpenAcademicWork,
  snapshot: Pick<OpenAcademicSnapshot, "query" | "contentSha256" | "snapshotId" | "fetchedAt">,
  subject: AcademicSubject
): { candidate?: OpenAcademicResourceCandidate; issue?: OpenAcademicImportIssue } {
  const parsed = importWorkSchema.safeParse(work);
  if (!parsed.success) return { issue: { code: "invalid_record", message: "Invalid OpenAlex record fields" } };
  work = parsed.data;
  const title = boundedText(work.displayName ?? work.title, 255);
  if (!title) return { issue: { providerRecordId: work.providerRecordId, code: "missing_title", message: "OpenAlex work has no usable title" } };
  if (!validateOpenAlexId(work.providerRecordId, "W")) {
    return { issue: { providerRecordId: work.providerRecordId, code: "invalid_record", message: "Provider record ID is not a valid OpenAlex work ID" } };
  }
  const landingPage = validateHttpUrl(boundedText(work.primaryLocation?.landingPageUrl, 500));
  const url = landingPage ?? work.providerRecordId;
  const sourceName = boundedText(work.primaryLocation?.source?.displayName, 160) ?? OPENALEX_PROVIDER;
  const fetchedAt = snapshotDate(snapshot.fetchedAt);
  const publicationYear = safePublicationYear(work.publicationYear);
  const rightsStatus = "official_link_only" as const;
  const fields = {
    title,
    subject,
    resourceType: "paper",
    author: authorLabel(work) ?? undefined,
    sourceName,
    url,
    publicationYear: publicationYear ?? undefined,
    rightsStatus
  };
  const metadata = {
    schemaVersion: OPEN_ACADEMIC_RESOURCE_IMPORT_VERSION,
    provider: OPENALEX_PROVIDER,
    providerBaseUrl: "https://api.openalex.org",
    providerRecordId: work.providerRecordId,
    snapshotId: snapshot.snapshotId,
    snapshotHash: snapshot.contentSha256,
    retrievedAt: snapshot.fetchedAt,
    subject,
    subjectSlug: snapshot.query.subjectSlug,
    subjectConfigVersion: snapshot.query.subjectConfigVersion,
    metadataLicense: OPENALEX_METADATA_LICENSE,
    disclosure: "仅导入公开书目元数据和官方入口；摘要、全文及受限内容未采集。",
    externalIds: { openalex: work.providerRecordId, doi: normalizeDoi(work.doi) ?? null },
    openAccess: work.openAccess ?? null,
    primaryLocation: work.primaryLocation ? { ...work.primaryLocation, landingPageUrl: landingPage ?? null } : null,
    metadataContract: buildResourceMetadata(fields)
  } satisfies Record<string, unknown>;
  return {
    candidate: {
      title,
      resourceType: "paper",
      subject,
      author: authorLabel(work),
      description: null,
      url,
      sourceName,
      doi: boundedText(normalizeDoi(work.doi), 160) ?? null,
      tags: tagsFor(work),
      publicationYear,
      citations: safeCitations(work.citedByCount),
      status: "published",
      rightsStatus,
      verifiedAt: null,
      metadata,
      externalProvider: OPENALEX_PROVIDER,
      externalRecordId: work.providerRecordId,
      externalSnapshotHash: snapshot.contentSha256,
      externalRetrievedAt: fetchedAt
    }
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isRecord(value: unknown): value is OpenAcademicWork {
  return importWorkSchema.safeParse(value).success;
}

export function parseOpenAcademicSnapshot(value: unknown): OpenAcademicSnapshot {
  const row = object(value);
  const query = object(row?.query);
  const response = object(row?.response);
  const validation = object(row?.validation);
  const license = object(row?.license);
  const records = row?.records;
  const snapshotId = text(row?.snapshotId);
  const contentSha256 = text(row?.contentSha256);
  const fetchedAt = text(row?.fetchedAt);
  const subjectConfig = OPEN_ACADEMIC_SUBJECTS.find((item) => item.slug === text(query?.subjectSlug));
  if (
    row?.schemaVersion !== OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION
    || row?.provider !== OPENALEX_PROVIDER
    || row?.providerBaseUrl !== "https://api.openalex.org"
    || license?.appliesTo !== "metadata"
    || !subjectConfig
    || query?.subject !== subjectConfig.subject
    || query?.subjectConfigVersion !== "openalex-subject-crosswalk.v1"
    || !/^[a-f0-9]{64}$/.test(contentSha256 ?? "")
    || snapshotId !== `sha256:${contentSha256}`
    || !fetchedAt || Number.isNaN(Date.parse(fetchedAt))
    || !response || !validation
    || !Array.isArray(records) || !records.every(isRecord)
    || response.resultCount !== records.length
    || validation.acceptedRecords !== records.length
    || !Number.isSafeInteger(validation.receivedRecords) || !Number.isSafeInteger(validation.rejectedRecords)
    || Number(validation.rejectedRecords) < 0
    || Number(validation.receivedRecords) !== records.length + Number(validation.rejectedRecords)
    || openAcademicContentSha256(value as OpenAcademicSnapshot) !== contentSha256
  ) {
    throw new Error("Invalid OpenAlex metadata snapshot: schema, provenance, hash or records are not acceptable");
  }
  return value as OpenAcademicSnapshot;
}
