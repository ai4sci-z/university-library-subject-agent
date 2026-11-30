import { contentHash, normalizeCrossrefWork, CROSSREF_PARSER_VERSION, CROSSREF_METADATA_LICENSE, type ScholarlySourceRecord } from "./scholarly-source.js";
import { buildResourceMetadata } from "./academic-metadata.js";
import { normalizeDoi, OPEN_ACADEMIC_SUBJECTS } from "./open-academic.js";

export const CROSSREF_RESOURCE_IMPORT_VERSION = "crossref-resource-import.v1";
export const CROSSREF_RESOURCE_PROVIDER = "Crossref";
export const CROSSREF_RESOURCE_SUBJECTS = ["哲学", "经济学", "法学", "教育学", "文学", "历史学", "理学", "工学", "农学", "医学", "管理学", "艺术学", "交叉学科"] as const;
export type CrossrefResourceSubject = typeof CROSSREF_RESOURCE_SUBJECTS[number];

export interface CrossrefResourceCandidate {
  title: string; resourceType: "paper"; subject: CrossrefResourceSubject; author: string | null;
  description: null; url: string; sourceName: string; doi: string; tags: string[];
  publicationYear: number | null; citations: number; status: "published";
  rightsStatus: "official_link_only"; verifiedAt: null; metadata: Record<string, unknown>;
  externalProvider: typeof CROSSREF_RESOURCE_PROVIDER; externalRecordId: string;
  externalSnapshotHash: string; externalRetrievedAt: Date;
}

function bounded(value: string | null, max: number, fallback: string) { return (value ?? fallback).slice(0, max); }

function publicSnapshot(record: ScholarlySourceRecord) {
  const payload = {
    doi: record.doi, title: record.title, sourceType: record.sourceType,
    authors: record.authors.map(({ name, orcid, affiliations }) => ({ name, orcid, affiliations })),
    publicationYear: record.publicationYear, containerTitle: record.metadata.containerTitle,
    publisher: record.metadata.publisher, subjects: record.metadata.subjects,
    citationCount: record.metadata.citationCount, license: record.license,
    officialUrl: `https://doi.org/${record.doi}`
  };
  return { provider: CROSSREF_RESOURCE_PROVIDER, sourceUrl: `https://api.crossref.org/works/${encodeURIComponent(record.doi)}`,
    license: CROSSREF_METADATA_LICENSE, parserVersion: CROSSREF_PARSER_VERSION,
    contentHash: contentHash(payload), payload };
}

export function mapCrossrefRecordToResource(record: ScholarlySourceRecord, subject: CrossrefResourceSubject, retrievedAt = new Date()): CrossrefResourceCandidate {
  if (!CROSSREF_RESOURCE_SUBJECTS.includes(subject)) throw new Error("Invalid Crossref subject");
  if (!OPEN_ACADEMIC_SUBJECTS.some((entry) => entry.subject === subject)) throw new Error("Invalid subject mapping");
  if (normalizeDoi(record.doi) !== record.doi || record.doi.length > 160) throw new Error("Invalid or overlong DOI");
  const snapshot = publicSnapshot(record);
  const names = record.authors.map((item) => item.name).filter(Boolean);
  const author = bounded(names.slice(0, 8).join("、") + (names.length > 8 ? "等" : ""), 160, "");
  const title = bounded(record.title, 255, "");
  if (!title.trim()) throw new Error("Missing Crossref title");
  const officialUrl = `https://doi.org/${record.doi.split("/").map(encodeURIComponent).join("/")}`;
  const fields = { title, subject, resourceType: "paper", author: author || undefined,
    sourceName: bounded(record.metadata.publisher, 160, CROSSREF_RESOURCE_PROVIDER),
    url: officialUrl, publicationYear: record.publicationYear ?? undefined,
    rightsStatus: "official_link_only" };
  const metadata = { schemaVersion: CROSSREF_RESOURCE_IMPORT_VERSION, provider: CROSSREF_RESOURCE_PROVIDER,
    providerRecordId: record.doi, retrievedAt: retrievedAt.toISOString(), subject,
    disclosure: "仅导入白名单书目元数据和 DOI 官方入口；摘要、全文及受限内容未采集。",
    snapshot, metadataContract: buildResourceMetadata(fields) } satisfies Record<string, unknown>;
  return { title, resourceType: "paper", subject,
    author: author ? bounded(author, 160, "") : null, description: null,
    url: officialUrl, sourceName: bounded(record.metadata.publisher, 160, CROSSREF_RESOURCE_PROVIDER),
    doi: record.doi, tags: record.metadata.subjects.slice(0, 30).map((tag) => tag.slice(0, 120)),
    publicationYear: record.publicationYear,
    citations: Number.isSafeInteger(record.metadata.citationCount) && Number(record.metadata.citationCount) >= 0
      && Number(record.metadata.citationCount) <= 2_147_483_647 ? record.metadata.citationCount! : 0,
    status: "published", rightsStatus: "official_link_only", verifiedAt: null, metadata,
    externalProvider: CROSSREF_RESOURCE_PROVIDER, externalRecordId: bounded(record.doi, 255, record.doi),
    externalSnapshotHash: snapshot.contentHash, externalRetrievedAt: retrievedAt };
}

export function mapCrossrefWorkToResource(raw: unknown, subject: CrossrefResourceSubject, requestedDoi?: string, retrievedAt = new Date()) {
  return mapCrossrefRecordToResource(normalizeCrossrefWork(raw, requestedDoi), subject, retrievedAt);
}
