import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { resources } from "../src/db/schema.js";
import { countImportIssue, withImportBatchAudit, type ImportAuditOptions, type ImportBatchCounts } from "../src/lib/import-batch-audit.js";
import {
  mapOpenAcademicWorkToResource,
  parseOpenAcademicSnapshot,
  type OpenAcademicImportIssue,
  type OpenAcademicResourceCandidate
} from "../src/lib/open-academic-resource-import.js";

export interface OpenAcademicImportResult {
  file: string;
  subject: string;
  snapshotId: string;
  records: number;
  created: number;
  updated: number;
  skipped: number;
  issues: OpenAcademicImportIssue[];
}

export interface OpenAcademicImportSummary {
  ok: boolean;
  files: number;
  records: number;
  created: number;
  updated: number;
  skipped: number;
  issues: OpenAcademicImportIssue[];
  batches: OpenAcademicImportResult[];
}

export interface OpenAcademicImportOptions extends ImportAuditOptions {
  store?: { upsert(candidate: OpenAcademicResourceCandidate): Promise<"created" | "updated"> };
}

function snapshotFiles(path: string): string[] {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`Snapshot path does not exist: ${absolute}`);
  if (statSync(absolute).isFile()) {
    if (!absolute.toLowerCase().endsWith(".json")) throw new Error(`Snapshot file must be JSON: ${absolute}`);
    return [absolute];
  }
  const files: string[] = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const child = join(absolute, entry.name);
    if (entry.isDirectory()) files.push(...snapshotFiles(child));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) files.push(child);
  }
  return files;
}

export function collectOpenAcademicSnapshotFiles(paths: readonly string[]): string[] {
  if (!paths.length) throw new Error("Provide at least one OpenAlex snapshot file or directory");
  return [...new Set(paths.flatMap(snapshotFiles))].sort((left, right) => left.localeCompare(right));
}

function resourceValues(candidate: OpenAcademicResourceCandidate) {
  return {
    title: candidate.title,
    resourceType: candidate.resourceType,
    subject: candidate.subject,
    author: candidate.author,
    description: candidate.description,
    url: candidate.url,
    sourceName: candidate.sourceName,
    doi: candidate.doi,
    tags: candidate.tags,
    publicationYear: candidate.publicationYear,
    citations: candidate.citations,
    status: candidate.status,
    rightsStatus: candidate.rightsStatus,
    verifiedAt: candidate.verifiedAt,
    metadata: candidate.metadata,
    externalProvider: candidate.externalProvider,
    externalRecordId: candidate.externalRecordId,
    externalSnapshotHash: candidate.externalSnapshotHash,
    externalRetrievedAt: candidate.externalRetrievedAt
  };
}

async function upsertResource(candidate: OpenAcademicResourceCandidate): Promise<"created" | "updated"> {
  const values = resourceValues(candidate);
  const existing = await db.select({ id: resources.id }).from(resources).where(and(
    eq(resources.externalProvider, candidate.externalProvider),
    eq(resources.externalRecordId, candidate.externalRecordId)
  )).limit(1);
  await db.insert(resources).values(values).onDuplicateKeyUpdate({
    // 只更新外部适配器拥有的字段；不覆盖管理员的 draft/rejected/archived 状态。
    set: {
      title: values.title,
      resourceType: values.resourceType,
      subject: values.subject,
      author: values.author,
      description: values.description,
      url: values.url,
      sourceName: values.sourceName,
      doi: values.doi,
      tags: values.tags,
      publicationYear: values.publicationYear,
      citations: values.citations,
      rightsStatus: values.rightsStatus,
      verifiedAt: values.verifiedAt,
      metadata: values.metadata,
      externalSnapshotHash: values.externalSnapshotHash,
      externalRetrievedAt: values.externalRetrievedAt
    }
  });
  return existing.length ? "updated" : "created";
}

async function importSnapshotFile(
  file: string,
  options: OpenAcademicImportOptions,
  counts: ImportBatchCounts
): Promise<OpenAcademicImportResult> {
  counts.files++;
  let snapshot: ReturnType<typeof parseOpenAcademicSnapshot>;
  try {
    snapshot = parseOpenAcademicSnapshot(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    countImportIssue(counts, "invalid_snapshot");
    return {
      file,
      subject: "未知",
      snapshotId: "",
      records: 0,
      created: 0,
      updated: 0,
      skipped: 1,
      issues: [{ code: "invalid_snapshot", message: `${basename(file)}: Invalid or unreadable OpenAlex metadata snapshot` }]
    };
  }

  const issues: OpenAcademicImportIssue[] = [];
  let created = 0;
  let updated = 0;
  let skipped = 0;
  counts.records += snapshot.records.length;
  for (const work of snapshot.records) {
    const mapped = mapOpenAcademicWorkToResource(work, snapshot, snapshot.query.subject);
    if (!mapped.candidate) {
      skipped += 1;
      countImportIssue(counts, mapped.issue?.code ?? "invalid_record");
      if (mapped.issue) issues.push(mapped.issue);
      continue;
    }
    if (options.dryRun) {
      created += 1;
      counts.created++;
      continue;
    }
    let outcome: "created" | "updated";
    try {
      outcome = options.store ? await options.store.upsert(mapped.candidate) : await upsertResource(mapped.candidate);
    } catch {
      countImportIssue(counts, "write_failed");
      throw new Error("Resource write failed");
    }
    counts[outcome]++;
    if (outcome === "created") created += 1;
    else updated += 1;
  }
  return {
    file,
    subject: snapshot.query.subject,
    snapshotId: snapshot.snapshotId,
    records: snapshot.records.length,
    created,
    updated,
    skipped,
    issues
  };
}

export async function importOpenAcademicSnapshotFile(
  file: string,
  options: OpenAcademicImportOptions = {}
): Promise<OpenAcademicImportResult> {
  return withImportBatchAudit("OpenAlex", options, (counts) => importSnapshotFile(file, options, counts));
}

export async function runOpenAcademicResourceImport(
  paths: readonly string[],
  options: OpenAcademicImportOptions = {}
): Promise<OpenAcademicImportSummary> {
  return withImportBatchAudit("OpenAlex", options, async (counts) => {
    const files = collectOpenAcademicSnapshotFiles(paths);
    const batches: OpenAcademicImportResult[] = [];
    for (const file of files) batches.push(await importSnapshotFile(file, options, counts));
    return {
      ok: batches.every((batch) => batch.skipped === 0 && batch.issues.length === 0),
      files: batches.length,
      records: counts.records,
      created: counts.created,
      updated: counts.updated,
      skipped: counts.skipped,
      issues: batches.flatMap((batch) => batch.issues),
      batches
    };
  });
}

function usage(): string {
  return [
    "Import validated OpenAlex metadata snapshots into published resources.",
    "",
    "Usage: tsx scripts/open-academic-import.ts <snapshot-file-or-directory> [more paths]",
    "  --dry-run  validate and map snapshots without writing MySQL",
    "",
    "Only metadata and credential-free official landing links are imported; abstract and full text are never stored."
  ].join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const dryRun = argv.includes("--dry-run");
  const paths = argv.filter((argument) => argument !== "--dry-run");
  const result = await runOpenAcademicResourceImport(paths, { dryRun });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
if (invoked === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("OpenAlex import failed; check the snapshot paths, arguments and database configuration.");
    process.exitCode = 1;
  }).finally(async () => {
    await pool.end();
  });
}
