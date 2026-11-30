import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { resources } from "../src/db/schema.js";
import { countImportIssue, withImportBatchAudit, type ImportAuditOptions, type ImportBatchCounts } from "../src/lib/import-batch-audit.js";
import { fetchCrossrefWork, normalizeDoi, type ScholarlySourceRecord } from "../src/lib/scholarly-source.js";
import { CROSSREF_RESOURCE_SUBJECTS, mapCrossrefRecordToResource, type CrossrefResourceCandidate, type CrossrefResourceSubject } from "../src/lib/crossref-resource-import.js";

export interface CrossrefResourceStore { upsert(candidate: CrossrefResourceCandidate): Promise<"created" | "updated">; }

function resourceValues(candidate: CrossrefResourceCandidate) {
  return { title: candidate.title, resourceType: candidate.resourceType, subject: candidate.subject,
    author: candidate.author, description: candidate.description, url: candidate.url,
    sourceName: candidate.sourceName, doi: candidate.doi, tags: candidate.tags,
    publicationYear: candidate.publicationYear, citations: candidate.citations,
    status: candidate.status, rightsStatus: candidate.rightsStatus, verifiedAt: candidate.verifiedAt,
    metadata: candidate.metadata, externalProvider: candidate.externalProvider,
    externalRecordId: candidate.externalRecordId, externalSnapshotHash: candidate.externalSnapshotHash,
    externalRetrievedAt: candidate.externalRetrievedAt };
}

export const mysqlCrossrefResourceStore: CrossrefResourceStore = { async upsert(candidate) {
  const values = resourceValues(candidate);
  const existing = await db.select({ id: resources.id }).from(resources).where(and(
    eq(resources.externalProvider, candidate.externalProvider), eq(resources.externalRecordId, candidate.externalRecordId)
  )).limit(1);
  await db.insert(resources).values(values).onDuplicateKeyUpdate({ set: {
    title: values.title, resourceType: values.resourceType, subject: values.subject,
    author: values.author, description: values.description, url: values.url,
    sourceName: values.sourceName, doi: values.doi, tags: values.tags,
    publicationYear: values.publicationYear, citations: values.citations,
    rightsStatus: values.rightsStatus, verifiedAt: values.verifiedAt, metadata: values.metadata,
    externalSnapshotHash: values.externalSnapshotHash, externalRetrievedAt: values.externalRetrievedAt
  } });
  return existing.length ? "updated" : "created";
} };

export interface CrossrefImportOptions extends ImportAuditOptions {
  store?: CrossrefResourceStore;
  fetch?: (doi: string) => Promise<ScholarlySourceRecord>;
}

type ImportStage = "invalid_doi" | "fetch_failed" | "doi_mismatch" | "invalid_record" | "write_failed";

async function importResources(dois: readonly string[], subject: CrossrefResourceSubject, options: CrossrefImportOptions, counts: ImportBatchCounts) {
  counts.records = dois.length;
  if (!dois.length || dois.length > 100) throw new Error("Provide 1 to 100 DOI values");
  if (!CROSSREF_RESOURCE_SUBJECTS.includes(subject)) throw new Error("Invalid subject");
  const store = options.store ?? mysqlCrossrefResourceStore;
  const fetcher = options.fetch ?? fetchCrossrefWork;
  let created = 0; let updated = 0;
  const issues: { recordIndex: number; code: ImportStage; message: string }[] = [];
  for (const [recordIndex, input] of dois.entries()) {
    let stage: ImportStage = "invalid_doi";
    try {
      const requestedDoi = normalizeDoi(input);
      stage = "fetch_failed";
      const record = await fetcher(requestedDoi);
      stage = "doi_mismatch";
      if (record.doi !== requestedDoi) throw new Error("Crossref DOI response did not match request");
      stage = "invalid_record";
      const candidate = mapCrossrefRecordToResource(record, subject);
      stage = "write_failed";
      const outcome = options.dryRun ? "created" : await store.upsert(candidate);
      counts[outcome]++;
      if (outcome === "created") created += 1; else updated += 1;
    } catch {
      countImportIssue(counts, stage);
      issues.push({ recordIndex, code: stage, message: `Crossref import failed: ${stage}` });
    }
  }
  return { ok: issues.length === 0, subject, records: dois.length, created, updated, skipped: issues.length, issues } as const;
}

export async function importCrossrefResources(dois: readonly string[], subject: CrossrefResourceSubject, options: CrossrefImportOptions = {}) {
  return withImportBatchAudit("Crossref", options, (counts) => importResources(dois, subject, options, counts));
}

function readInputs(inputs: string[], counts: ImportBatchCounts) {
  return inputs.flatMap((input) => {
    const path = resolve(input); if (!existsSync(path)) return [input];
    counts.files++;
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const list = Array.isArray(value) ? value : value && typeof value === "object" ? (value as { dois?: unknown }).dois : undefined;
    if (!Array.isArray(list)) throw new Error("DOI file must be an array or {dois: []}");
    return list.map(String);
  });
}

export async function runCrossrefResourceImportCli(argv: string[], options: CrossrefImportOptions = {}) {
  const cliOptions = { ...options, dryRun: argv.includes("--dry-run") || options.dryRun === true };
  return withImportBatchAudit("Crossref", cliOptions, async (counts) => {
    const subjectIndex = argv.indexOf("--subject");
    const subject = subjectIndex >= 0 ? argv[subjectIndex + 1] as CrossrefResourceSubject : undefined;
    const inputs = argv.filter((item, index) => item !== "--dry-run" && (subjectIndex < 0 || (index !== subjectIndex && index !== subjectIndex + 1)));
    if (!subject || !inputs.length) throw new Error("Invalid import arguments");
    return importResources(readInputs(inputs, counts), subject, cliOptions, counts);
  });
}

async function main() {
  const result = await runCrossrefResourceImportCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.issues.length > 0) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error("Crossref resource import failed"); process.exitCode = 1; }).finally(async () => pool.end());
}
