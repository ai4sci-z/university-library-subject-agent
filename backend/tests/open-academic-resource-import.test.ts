import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import { db } from "../src/db/client.js";
import { runOpenAcademicResourceImport, importOpenAcademicSnapshotFile } from "../scripts/open-academic-import.js";
import type { ImportAuditEvent } from "../src/lib/import-batch-audit.js";
import {
  OPEN_ACADEMIC_SUBJECTS,
  buildOpenAcademicSnapshot,
  openAcademicContentSha256,
  type OpenAcademicSnapshot
} from "../src/lib/open-academic.ts";
import {
  mapOpenAcademicWorkToResource,
  parseOpenAcademicSnapshot
} from "../src/lib/open-academic-resource-import.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/openalex-works-page.json", import.meta.url), "utf8")) as {
  meta: { count: number; next_cursor: string };
  results: Record<string, unknown>[];
};

function snapshot(): OpenAcademicSnapshot {
  return buildOpenAcademicSnapshot({
    config: OPEN_ACADEMIC_SUBJECTS[0]!,
    cursor: "*",
    perPage: 100,
    requestUrl: "https://api.openalex.org/works?api_key=REDACTED",
    authentication: "api_key",
    payload: fixture,
    fetchedAt: "2026-09-15T10:00:00.000Z"
  });
}

beforeEach((t) => {
  for (const method of ["select", "insert", "transaction"] as const) {
    t.mock.method(db, method, () => { throw new Error("Unit test attempted database access"); });
  }
});

function importFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "openalex-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "PRIVATE_INPUT_PATH.json");
  writeFileSync(file, JSON.stringify(snapshot()));
  const events: ImportAuditEvent[] = [];
  return { dir, file, events, auditSink: async (event: ImportAuditEvent) => { events.push(event); } };
}

test("OpenAlex whole script loads, and a multi-file import emits one safe batch event", async (t) => {
  const fixture = importFixture(t);
  const second = join(fixture.dir, "second.json");
  writeFileSync(second, JSON.stringify(snapshot()));
  let writes = 0;
  const result = await runOpenAcademicResourceImport([fixture.dir], {
    store: { upsert: async () => ++writes <= 2 ? "created" : "updated" }, auditSink: fixture.auditSink
  });
  assert.equal(result.ok, true);
  assert.equal(fixture.events.length, 1);
  const event = fixture.events[0]!;
  assert.equal(event.outcome, "success");
  assert.deepEqual([event.after.files, event.after.records, event.after.created, event.after.updated], [2, 4, 2, 2]);
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE_INPUT_PATH|10\.|openalex\.org|displayName|title|abstract/);
});

test("OpenAlex partial validation failure and direct file calls are audited once", async (t) => {
  const fixture = importFixture(t);
  const bad = join(fixture.dir, "PRIVATE_BAD_PATH.json");
  writeFileSync(bad, "PRIVATE_BAD_BODY");
  const result = await runOpenAcademicResourceImport([fixture.dir], {
    store: { upsert: async () => "created" }, auditSink: fixture.auditSink
  });
  assert.equal(result.ok, false);
  assert.equal(fixture.events.length, 1);
  assert.equal(fixture.events[0]!.outcome, "failure");
  assert.deepEqual([fixture.events[0]!.after.created, fixture.events[0]!.after.skipped], [2, 1]);
  assert.deepEqual(fixture.events[0]!.after.issueCounts, { invalid_snapshot: 1 });
  await importOpenAcademicSnapshotFile(bad, { auditSink: fixture.auditSink });
  assert.equal(fixture.events.length, 2);
  assert.doesNotMatch(JSON.stringify(fixture.events), /PRIVATE_|\.json/);
});

test("OpenAlex thrown write failure retains partial counts without leaking errors", async (t) => {
  const fixture = importFixture(t);
  let writes = 0;
  await assert.rejects(runOpenAcademicResourceImport([fixture.file], {
    store: { upsert: async () => {
      if (++writes === 2) throw new Error("PRIVATE_SQL_COOKIE_PROMPT_BODY");
      return "created";
    } }, auditSink: fixture.auditSink
  }), (error: Error) => error.message === "OpenAlex resource import failed" && error.cause === undefined);
  assert.equal(fixture.events.length, 1);
  const event = fixture.events[0]!;
  assert.equal(event.outcome, "failure");
  assert.deepEqual([event.after.records, event.after.created, event.after.skipped, event.after.exceptionCount], [2, 1, 1, 1]);
  assert.deepEqual(event.after.issueCounts, { write_failed: 1 });
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE_|openalex\.org|10\./);
});

test("OpenAlex dry-run success, invalid snapshot and thrown path errors never touch store or audit", async (t) => {
  const fixture = importFixture(t);
  let writes = 0;
  const options = { dryRun: true, auditSink: fixture.auditSink, store: { upsert: async (): Promise<"created"> => { writes++; throw new Error("Unexpected write"); } } };
  const result = await runOpenAcademicResourceImport([fixture.file], options);
  assert.equal(result.created, 2);
  await importOpenAcademicSnapshotFile(join(fixture.dir, "missing.json"), options);
  await assert.rejects(runOpenAcademicResourceImport([join(fixture.dir, "missing.json")], options));
  assert.equal(writes, 0);
  assert.equal(fixture.events.length, 0);
  const defaultSinkDryRun = await runOpenAcademicResourceImport([fixture.file], { dryRun: true });
  assert.equal(defaultSinkDryRun.created, 2);
});

test("OpenAlex default audit sink runs on success with an injected store and on missing path failure", async (t) => {
  const fixture = importFixture(t);
  const saved: unknown[] = [];
  t.mock.method(db, "insert", () => ({ values: async (record: unknown) => { saved.push(record); } }) as never);
  await runOpenAcademicResourceImport([fixture.file], { store: { upsert: async () => "created" } });
  await assert.rejects(runOpenAcademicResourceImport([join(fixture.dir, "missing-PRIVATE_PATH.json")]));
  assert.equal(saved.length, 2);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_PATH|\.json/);
});

test("OpenAlex audit sink failure rejects once without leaking SQL or provider data", async (t) => {
  const fixture = importFixture(t);
  let calls = 0;
  await assert.rejects(importOpenAcademicSnapshotFile(fixture.file, {
    store: { upsert: async () => "created" },
    auditSink: async () => { calls++; throw new Error("PRIVATE_AUDIT_SQL"); }
  }), (error: Error) => error.message === "Import audit write failed" && error.cause === undefined);
  assert.equal(calls, 1);
});

test("OpenAlex快照映射为可检索资源并保留来源与权利边界", () => {
  const current = snapshot();
  const mapped = mapOpenAcademicWorkToResource(current.records[0]!, current, current.query.subject);
  assert.ok(mapped.candidate);
  const candidate = mapped.candidate;
  assert.equal(candidate.resourceType, "paper");
  assert.equal(candidate.subject, "哲学");
  assert.equal(candidate.externalProvider, "OpenAlex");
  assert.equal(candidate.externalRecordId, "https://openalex.org/W2741809807");
  assert.equal(candidate.externalSnapshotHash, current.contentSha256);
  assert.equal(candidate.rightsStatus, "official_link_only");
  assert.equal(candidate.status, "published");
  assert.ok(candidate.url.startsWith("https://"));
  assert.equal(candidate.metadata.disclosure, "仅导入公开书目元数据和官方入口；摘要、全文及受限内容未采集。");
  assert.equal(JSON.stringify(candidate).includes("THIS_SECRET_ABSTRACT_MUST_NOT_BE_STORED"), false);
  assert.equal(JSON.stringify(candidate).includes("full-text-must-not-be-stored"), false);
});

test("格式错误但重新签入hash的记录不能进入映射器，缺少response也稳定拒绝", () => {
  const current = snapshot();
  const malformed = { ...current, records: [{ ...current.records[0]!, authorships: [null] }] } as unknown as OpenAcademicSnapshot;
  malformed.contentSha256 = openAcademicContentSha256(malformed);
  malformed.snapshotId = `sha256:${malformed.contentSha256}`;
  assert.throws(() => parseOpenAcademicSnapshot(malformed), /Invalid OpenAlex metadata snapshot/);
  assert.throws(() => parseOpenAcademicSnapshot({ ...current, response: undefined }), /Invalid OpenAlex metadata snapshot/);
});

test("长作者、长入口和计数按数据库边界映射，不复制额外嵌套字段", () => {
  const current = snapshot();
  const work = structuredClone(current.records[0]!);
  work.authorships = Array.from({ length: 10 }, (_, index) => ({
    author: { id: `https://openalex.org/A${index + 1}`, displayName: "Author ".repeat(15) + index }
  }));
  work.primaryLocation = {
    landingPageUrl: `https://example.edu/${"a".repeat(510)}`,
    pdfUrl: "https://example.edu/private.pdf",
    source: { id: "https://openalex.org/S1", displayName: "Journal", abstract: "PRIVATE_ABSTRACT" }
  } as unknown as typeof work.primaryLocation;
  work.citedByCount = 2 ** 40;
  const mapped = mapOpenAcademicWorkToResource(work, current, current.query.subject);
  assert.ok(mapped.candidate);
  assert.ok(mapped.candidate.author!.length <= 160);
  assert.equal(mapped.candidate.url, work.providerRecordId);
  assert.equal(mapped.candidate.citations, 0);
  assert.doesNotMatch(JSON.stringify(mapped.candidate), /PRIVATE_ABSTRACT|private\.pdf/);
});

test("快照导入前校验schema、学科配置、内容hash和记录ID", () => {
  const current = snapshot();
  assert.equal(parseOpenAcademicSnapshot(JSON.parse(JSON.stringify(current))).snapshotId, current.snapshotId);
  assert.throws(() => parseOpenAcademicSnapshot({ ...current, contentSha256: "0".repeat(64) }), /Invalid OpenAlex metadata snapshot/);
  assert.throws(() => parseOpenAcademicSnapshot({
    ...current,
    query: { ...current.query, subject: "工学" }
  }), /Invalid OpenAlex metadata snapshot/);
  assert.throws(() => parseOpenAcademicSnapshot({
    ...current,
    records: [{ ...current.records[0], providerRecordId: "https://evil.example/W1" }]
  }), /Invalid OpenAlex metadata snapshot/);
  assert.throws(() => parseOpenAcademicSnapshot({
    ...current,
    records: [{ ...current.records[0], displayName: "被篡改的标题" }]
  }), /Invalid OpenAlex metadata snapshot/);
});
