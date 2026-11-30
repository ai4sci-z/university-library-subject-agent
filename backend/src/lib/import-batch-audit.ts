import { randomUUID } from "node:crypto";
import { writeAudit } from "./audit.js";

type ImportProvider = "OpenAlex" | "Crossref";
type ImportIssueCode = "invalid_snapshot" | "missing_title" | "invalid_record" | "invalid_doi" | "fetch_failed" | "doi_mismatch" | "write_failed";

export interface ImportBatchCounts {
  files: number;
  records: number;
  created: number;
  updated: number;
  skipped: number;
  exceptionCount: number;
  issueCounts: Partial<Record<ImportIssueCode, number>>;
}

export interface ImportAuditEvent {
  actor: null;
  actorRole: "system";
  context: { requestId: string };
  action: "resource.import.openalex" | "resource.import.crossref";
  targetType: "resource_import";
  targetId: ImportProvider;
  after: ImportBatchCounts & { dryRun: false };
  outcome: "success" | "failure";
  reason?: "import_failed" | "import_partial_failure";
}

export interface ImportAuditOptions {
  dryRun?: boolean;
  audit?: { requestId?: string };
  auditSink?: (event: ImportAuditEvent) => Promise<void>;
}

export function countImportIssue(counts: ImportBatchCounts, code: ImportIssueCode) {
  counts.skipped++;
  counts.issueCounts[code] = (counts.issueCounts[code] ?? 0) + 1;
}

/** One terminal event per batch; never hand raw input, provider objects or errors to the sink. */
export async function withImportBatchAudit<T>(
  provider: ImportProvider,
  options: ImportAuditOptions,
  run: (counts: ImportBatchCounts) => Promise<T>
): Promise<T> {
  const counts: ImportBatchCounts = { files: 0, records: 0, created: 0, updated: 0, skipped: 0, exceptionCount: 0, issueCounts: {} };
  let result!: T;
  let failed = false;
  try {
    result = await run(counts);
  } catch {
    failed = true;
    counts.exceptionCount = 1;
  }
  if (!options.dryRun) {
    const suppliedId = options.audit?.requestId;
    const requestId = suppliedId && /^[A-Za-z0-9_-]{1,64}$/.test(suppliedId) ? suppliedId : randomUUID();
    const event: ImportAuditEvent = {
      actor: null, actorRole: "system", context: { requestId },
      action: provider === "OpenAlex" ? "resource.import.openalex" : "resource.import.crossref",
      targetType: "resource_import", targetId: provider,
      after: { dryRun: false, files: counts.files, records: counts.records, created: counts.created,
        updated: counts.updated, skipped: counts.skipped, exceptionCount: counts.exceptionCount, issueCounts: { ...counts.issueCounts } },
      outcome: failed || counts.skipped > 0 ? "failure" : "success",
      reason: failed ? "import_failed" : counts.skipped > 0 ? "import_partial_failure" : undefined
    };
    try {
      await (options.auditSink ?? writeAudit)(event);
    } catch {
      // Do not retry a terminal audit write: an uncertain commit must not produce duplicates.
      throw new Error("Import audit write failed");
    }
  }
  if (failed) throw new Error(`${provider} resource import failed`);
  return result;
}
