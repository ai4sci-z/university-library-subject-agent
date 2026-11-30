import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { mapCrossrefWorkToResource } from "../src/lib/crossref-resource-import.js";
import { importCrossrefResources, runCrossrefResourceImportCli } from "../scripts/crossref-resource-import.js";
import { normalizeCrossrefWork } from "../src/lib/scholarly-source.js";
import { db } from "../src/db/client.js";
import type { ImportAuditEvent } from "../src/lib/import-batch-audit.js";

beforeEach((t) => {
  for (const method of ["select", "insert", "transaction"] as const) {
    t.mock.method(db, method, () => { throw new Error("Unit test attempted database access"); });
  }
});

function captureAudit() {
  const events: ImportAuditEvent[] = [];
  return { events, auditSink: async (event: ImportAuditEvent) => { events.push(event); } };
}

test("Crossref resource mapping is metadata-only and keeps DOI official entry", () => {
  const candidate = mapCrossrefWorkToResource({ DOI: "10.1234/ABC", title: ["A title"], URL: "https://publisher.example/full", abstract: "secret", author: [{ given: "Ada", family: "Lovelace" }], publisher: "Publisher" }, "工学", undefined, new Date("2026-01-02T03:04:05.000Z"));
  assert.equal(candidate.url, "https://doi.org/10.1234/abc");
  assert.equal(candidate.description, null);
  assert.equal(candidate.externalProvider, "Crossref");
  assert.equal(candidate.externalRecordId, "10.1234/abc");
  assert.equal(candidate.externalRetrievedAt.toISOString(), "2026-01-02T03:04:05.000Z");
  assert.equal("abstract" in candidate.metadata, false);
  assert.equal(JSON.stringify(candidate.metadata).includes("secret"), false);
  assert.equal(candidate.metadata.snapshot && typeof candidate.metadata.snapshot === "object", true);
  assert.equal("metadataContract" in candidate.metadata, true);
  assert.match(candidate.externalSnapshotHash, /^[a-f0-9]{64}$/);
});

test("Crossref import supports dry-run and injected store", async () => {
  let writes = 0;
  const audit = captureAudit();
  const result = await importCrossrefResources(["10.1234/example"], "哲学", {
    auditSink: audit.auditSink,
    dryRun: true,
    store: { upsert: async () => { writes += 1; return "created"; } },
    fetch: async () => normalizeCrossrefWork({ DOI: "10.1234/example", title: ["Title"] })
  });
  assert.equal(result.created, 1);
  assert.equal(writes, 0);
  assert.equal(audit.events.length, 0);
});

test("Crossref import is idempotent by provider and normalized DOI", async () => {
  const identities = new Set<string>();
  const store = { upsert: async (candidate: ReturnType<typeof mapCrossrefWorkToResource>) => {
    const key = `${candidate.externalProvider}:${candidate.externalRecordId}`;
    const action = identities.has(key) ? "updated" as const : "created" as const;
    identities.add(key);
    return action;
  } };
  const fetch = async (doi: string) => normalizeCrossrefWork({ DOI: doi, title: ["Title"] });
  const audit = captureAudit();
  const first = await importCrossrefResources(["10.1234/EXAMPLE"], "理学", { store, fetch, auditSink: audit.auditSink });
  const second = await importCrossrefResources(["https://doi.org/10.1234/example"], "理学", { store, fetch, auditSink: audit.auditSink });
  assert.deepEqual([first.created, first.updated, second.created, second.updated, identities.size], [1, 0, 0, 1, 1]);
  assert.equal(audit.events.length, 2);
  assert.deepEqual(audit.events.map((event) => [event.outcome, event.after.created, event.after.updated]), [["success", 1, 0], ["success", 0, 1]]);
});

test("Crossref fixture fetch rejects a mismatched DOI response", async () => {
  const result = await importCrossrefResources(["10.1234/requested"], "理学", {
    auditSink: captureAudit().auditSink,
    fetch: async () => normalizeCrossrefWork({ DOI: "10.1234/other", title: ["Fixture"] })
  });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "doi_mismatch");
});

test("Crossref dry-run validates mapping and never truncates DOI identity", async () => {
  const doi = `10.1234/${"x".repeat(160)}`;
  const audit = captureAudit();
  const result = await importCrossrefResources([doi], "理学", {
    dryRun: true,
    auditSink: audit.auditSink,
    fetch: async () => normalizeCrossrefWork({ DOI: doi, title: ["Fixture"] })
  });
  assert.equal(result.ok, false);
  assert.equal(result.created, 0);
  assert.equal(result.issues[0]?.code, "invalid_record");
  assert.equal(audit.events.length, 0);
});

test("Crossref partial failure is unsuccessful and never exposes database/provider error payload", async () => {
  let attempts = 0;
  const audit = captureAudit();
  const result = await importCrossrefResources(["10.1234/valid", "10.1234/failure"], "理学", {
    auditSink: audit.auditSink,
    fetch: async (doi) => normalizeCrossrefWork({ DOI: doi, title: ["Fixture"] }),
    store: { upsert: async () => {
      if (++attempts > 1) throw new Error("Failed SQL; Authorization: Bearer PRIVATE_SENTINEL; password=VALUE_SENTINEL");
      return "created";
    } }
  });
  assert.equal(result.ok, false);
  assert.equal(result.created, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.issues[0]?.code, "write_failed");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL|VALUE_SENTINEL|SQL|Authorization/);
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0]!.outcome, "failure");
  assert.equal(audit.events[0]!.after.created, 1);
  assert.equal(audit.events[0]!.after.skipped, 1);
  assert.deepEqual(audit.events[0]!.after.issueCounts, { write_failed: 1 });
  assert.doesNotMatch(JSON.stringify(audit.events), /PRIVATE_SENTINEL|VALUE_SENTINEL|SQL|Authorization|10\.1234|Fixture/);
});

test("Crossref validation exceptions are audited once and dry-run exceptions never invoke the sink", async () => {
  const audit = captureAudit();
  await assert.rejects(importCrossrefResources([], "工学", { auditSink: audit.auditSink }), /Crossref resource import failed/);
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0]!.outcome, "failure");
  assert.equal(audit.events[0]!.after.exceptionCount, 1);
  await assert.rejects(importCrossrefResources([], "工学", { dryRun: true, auditSink: audit.auditSink }));
  assert.equal(audit.events.length, 1);
});

test("Crossref CLI audits unreadable input and uses the real sink by default even with an injected fetch", async (t) => {
  const audit = captureAudit();
  await assert.rejects(runCrossrefResourceImportCli(["--subject", "工学", "package.json"], { auditSink: audit.auditSink }));
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0]!.after.exceptionCount, 1);
  assert.doesNotMatch(JSON.stringify(audit.events), /package\.json|dois:|DOI file/);
  assert.equal(audit.events[0]!.after.files, 1);
  await assert.rejects(runCrossrefResourceImportCli(["--dry-run", "--subject", "工学", "package.json"], { auditSink: audit.auditSink }));
  assert.equal(audit.events.length, 1);
  const saved: unknown[] = [];
  t.mock.method(db, "insert", () => ({ values: async (record: unknown) => { saved.push(record); } }) as never);
  const result = await importCrossrefResources(["10.1234/provider-failure"], "工学", {
    fetch: async () => { throw new Error("PRIVATE_PROVIDER_RESPONSE"); }
  });
  assert.equal(result.ok, false);
  assert.equal(saved.length, 1);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_PROVIDER_RESPONSE|10\.1234/);
});

test("Crossref CLI success and provider failure emit one event per invocation; default dry-run never writes", async () => {
  const audit = captureAudit();
  const fetch = async (doi: string) => normalizeCrossrefWork({ DOI: doi, title: ["PRIVATE_TITLE"] });
  await runCrossrefResourceImportCli(["--subject", "工学", "10.1234/example"], {
    fetch, store: { upsert: async () => "created" }, auditSink: audit.auditSink
  });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0]!.outcome, "success");
  await importCrossrefResources(["10.1234/example"], "工学", {
    fetch: async () => { throw new Error("PRIVATE_PROVIDER_BODY"); }, auditSink: audit.auditSink
  });
  assert.equal(audit.events.length, 2);
  assert.deepEqual(audit.events[1]!.after.issueCounts, { fetch_failed: 1 });
  assert.doesNotMatch(JSON.stringify(audit.events), /PRIVATE_|10\.1234/);
  const dry = await runCrossrefResourceImportCli(["--dry-run", "--subject", "工学", "10.1234/example"], { fetch });
  assert.equal(dry.created, 1);
});

test("Crossref audit sink failure cannot masquerade as import success or leak its error", async () => {
  let calls = 0;
  await assert.rejects(importCrossrefResources(["10.1234/ok"], "工学", {
    fetch: async (doi) => normalizeCrossrefWork({ DOI: doi, title: ["PRIVATE_TITLE"] }),
    store: { upsert: async () => "created" },
    auditSink: async () => { calls++; throw new Error("PRIVATE_AUDIT_SQL"); }
  }), (error: Error) => error.message === "Import audit write failed" && error.cause === undefined);
  assert.equal(calls, 1);
});

test("Crossref mapped fields respect SQL limits and metadata contract matches persisted values", () => {
  const candidate = mapCrossrefWorkToResource({ DOI: "10.1234/valid", title: ["x".repeat(300)],
    author: Array.from({ length: 20 }, () => ({ given: "A".repeat(120), family: "B".repeat(120) })),
    publisher: "P".repeat(200), "is-referenced-by-count": 1.5 }, "理学");
  assert.equal(candidate.title.length, 255);
  assert.ok(candidate.author!.length <= 160);
  assert.equal(candidate.sourceName.length, 160);
  assert.equal(candidate.citations, 0);
  assert.equal((candidate.metadata.metadataContract as { fields: { title: string } }).fields.title, candidate.title);
});
