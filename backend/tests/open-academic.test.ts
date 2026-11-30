import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseOpenAcademicFetchArgs } from "../scripts/open-academic-fetch.ts";
import {
  OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION,
  OPEN_ACADEMIC_SUBJECTS,
  OPENALEX_SELECTED_FIELDS,
  OpenAcademicFetchError,
  OpenAlexClient,
  buildOpenAcademicSnapshot,
  normalizeDoi,
  normalizeOpenAlexWork,
  normalizeOrcid,
  parseRetryAfter,
  validateHttpUrl,
  validateOpenAlexId,
  writeOpenAcademicSnapshot
} from "../src/lib/open-academic.ts";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(resolve(testDirectory, "fixtures/openalex-works-page.json"), "utf8")) as {
  meta: { count: number; next_cursor: string };
  results: Record<string, unknown>[];
};
const philosophy = OPEN_ACADEMIC_SUBJECTS[0]!;

function fixtureResponse(headers?: HeadersInit): Response {
  return Response.json(structuredClone(fixture), { headers });
}

function fixtureSnapshot(results = fixture.results, fetchedAt = "2026-08-05T00:00:00.000Z", headers?: Headers) {
  return buildOpenAcademicSnapshot({
    config: philosophy,
    cursor: "*",
    perPage: 100,
    requestUrl: "https://api.openalex.org/works?api_key=REDACTED",
    authentication: "api_key",
    payload: { meta: fixture.meta, results },
    headers: headers ?? new Headers({ "x-request-id": "request-1", "x-ratelimit-remaining": "999" }),
    fetchedAt
  });
}

test("13 学科配置完整、唯一且可审计", () => {
  assert.deepEqual(OPEN_ACADEMIC_SUBJECTS.map((item) => item.subject), [
    "哲学", "经济学", "法学", "教育学", "文学", "历史学", "理学",
    "工学", "农学", "医学", "管理学", "艺术学", "交叉学科"
  ]);
  assert.equal(new Set(OPEN_ACADEMIC_SUBJECTS.map((item) => item.slug)).size, 13);
  for (const subject of OPEN_ACADEMIC_SUBJECTS) {
    assert.ok(subject.search.length > 0);
    assert.match(subject.slug, /^[a-z][a-z-]*$/);
  }
});

test("请求 select 严格限制为元数据，API key 和 mailto 都不会进入快照", async () => {
  assert.equal(OPENALEX_SELECTED_FIELDS.includes("abstract_inverted_index" as never), false);
  assert.equal(OPENALEX_SELECTED_FIELDS.includes("best_oa_location" as never), false);
  assert.equal(OPENALEX_SELECTED_FIELDS.includes("content_url" as never), false);

  const requested: URL[] = [];
  const keyClient = new OpenAlexClient({
    apiKey: "top-secret-key",
    minIntervalMs: 0,
    fetchImpl: async (input) => {
      requested.push(new URL(String(input)));
      return fixtureResponse();
    }
  });
  const keySnapshot = await keyClient.fetchPage(philosophy);
  assert.equal(requested[0]?.searchParams.get("api_key"), "top-secret-key");
  const serialized = JSON.stringify(keySnapshot);
  assert.equal(serialized.includes("top-secret-key"), false);
  assert.equal(serialized.includes("THIS_SECRET_ABSTRACT_MUST_NOT_BE_STORED"), false);
  assert.equal(serialized.includes("full-text-must-not-be-stored"), false);
  assert.equal(keySnapshot.query.authentication, "api_key");

  requested.length = 0;
  const mailtoClient = new OpenAlexClient({
    mailto: "research@example.edu",
    minIntervalMs: 0,
    fetchImpl: async (input) => {
      requested.push(new URL(String(input)));
      return fixtureResponse();
    }
  });
  const mailtoSnapshot = await mailtoClient.fetchPage(philosophy);
  assert.equal(requested[0]?.searchParams.get("mailto"), "research@example.edu");
  assert.equal(JSON.stringify(mailtoSnapshot).includes("research@example.edu"), false);
  assert.equal(mailtoSnapshot.query.authentication, "mailto");
});

test("归一化不编造缺失字段，并提供确定性排序与稳定内容哈希", () => {
  const first = fixtureSnapshot(fixture.results, "2026-08-05T00:00:00.000Z");
  const second = fixtureSnapshot([...fixture.results].reverse(), "2026-08-06T00:00:00.000Z");
  const third = fixtureSnapshot(fixture.results, "2026-08-07T00:00:00.000Z", new Headers({
    "x-request-id": "request-2",
    "x-ratelimit-remaining": "1"
  }));
  assert.deepEqual(first.records.map((work) => work.providerRecordId), [
    "https://openalex.org/W2741809807",
    "https://openalex.org/W2741809808"
  ]);
  assert.equal(first.records[0]?.doi, "10.1038/s41586-020-2649-2");
  assert.deepEqual(first.records[0]?.topics?.map((topic) => topic.id), [
    "https://openalex.org/T10001",
    "https://openalex.org/T10002"
  ]);
  const incomplete = first.records[1]!;
  assert.equal(Object.hasOwn(incomplete, "doi"), false);
  assert.equal(Object.hasOwn(incomplete, "authorships"), false);
  assert.equal(Object.hasOwn(incomplete, "primaryLocation"), false);
  assert.equal(first.contentSha256, second.contentSha256);
  assert.equal(first.contentSha256, third.contentSha256);
  assert.equal(first.snapshotId, `sha256:${first.contentSha256}`);
  assert.match(first.contentSha256, /^[a-f0-9]{64}$/);
  assert.equal(first.license.appliesTo, "metadata");
});

test("外部 ID、DOI、ORCID 和 URL 校验拒绝不可信值而不填默认值", () => {
  assert.equal(normalizeDoi(" DOI: https://doi.org/10.1234/Example.1. "), "10.1234/example.1");
  assert.equal(normalizeDoi("javascript:alert(1)"), undefined);
  assert.equal(normalizeOrcid("https://orcid.org/0000-0002-1825-0097"), "https://orcid.org/0000-0002-1825-0097");
  assert.equal(normalizeOrcid("0000-0002-1825-0098"), undefined);
  assert.equal(validateOpenAlexId("https://openalex.org/W123", "W"), "https://openalex.org/W123");
  assert.equal(validateOpenAlexId("https://evil.example/W123", "W"), undefined);
  assert.equal(validateHttpUrl("https://user:pass@example.org/private"), undefined);
  assert.equal(validateHttpUrl("file:///etc/passwd"), undefined);

  const normalized = normalizeOpenAlexWork({
    id: "https://openalex.org/W9",
    doi: "not-a-doi",
    publication_date: "2026-99-99",
    ids: { pmid: "javascript:alert(1)" },
    primary_location: { landing_page_url: "javascript:alert(1)" }
  });
  assert.ok(normalized.work);
  assert.equal(Object.hasOwn(normalized.work!, "doi"), false);
  assert.deepEqual(normalized.issues.map((issue) => issue.code).sort(), ["invalid_date", "invalid_doi", "invalid_external_id", "invalid_url"]);
  assert.equal(normalizeOpenAlexWork({ id: "W9" }).work, undefined);
});

test("429 尊重 Retry-After，5xx/超时可重试，4xx 立即失败", async () => {
  let clock = Date.parse("2026-08-05T00:00:00.000Z");
  const delays: number[] = [];
  let calls = 0;
  const rateLimited = new OpenAlexClient({
    mailto: "research@example.edu",
    minIntervalMs: 0,
    random: () => 0,
    now: () => new Date(clock),
    sleep: async (milliseconds) => { delays.push(milliseconds); clock += milliseconds; },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("busy", { status: 429, headers: { "retry-after": "2" } });
      return fixtureResponse();
    }
  });
  await rateLimited.fetchPage(philosophy);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [2_000]);

  calls = 0;
  const timeoutAndServerError = new OpenAlexClient({
    mailto: "research@example.edu",
    minIntervalMs: 0,
    timeoutMs: 5,
    maxAttempts: 3,
    random: () => 0,
    sleep: async () => undefined,
    fetchImpl: async (_input, init) => {
      calls += 1;
      if (calls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "AbortError")), { once: true });
        });
      }
      if (calls === 2) return new Response("temporary", { status: 503 });
      return fixtureResponse();
    }
  });
  await timeoutAndServerError.fetchPage(philosophy);
  assert.equal(calls, 3);

  calls = 0;
  const badRequest = new OpenAlexClient({
    mailto: "research@example.edu",
    minIntervalMs: 0,
    fetchImpl: async () => { calls += 1; return new Response("bad query", { status: 400 }); }
  });
  await assert.rejects(badRequest.fetchPage(philosophy), (error: unknown) => {
    assert.ok(error instanceof OpenAcademicFetchError);
    assert.equal(error.status, 400);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(calls, 1);
});

test("Retry-After 支持秒数与 HTTP 日期", () => {
  const now = Date.parse("2026-08-05T00:00:00.000Z");
  assert.equal(parseRetryAfter("1.25", now), 1_250);
  assert.equal(parseRetryAfter("Wed, 05 Aug 2026 00:00:03 GMT", now), 3_000);
  assert.equal(parseRetryAfter("invalid", now), undefined);
});

test("快照按 schema version 与内容哈希幂等落盘，不接触生产数据库", (context) => {
  const outputRoot = mkdtempSync(join(tmpdir(), "open-academic-test-"));
  context.after(() => rmSync(outputRoot, { recursive: true, force: true }));
  const snapshot = fixtureSnapshot();
  const first = writeOpenAcademicSnapshot(outputRoot, snapshot, 1);
  const second = writeOpenAcademicSnapshot(outputRoot, fixtureSnapshot(fixture.results, "2026-08-06T00:00:00.000Z"), 1);
  assert.equal(first, second);
  assert.match(first, /philosophy\/page-00001-[a-f0-9]{16}\.json$/);
  const persisted = JSON.parse(readFileSync(first, "utf8")) as Record<string, unknown>;
  assert.equal(persisted.schemaVersion, OPEN_ACADEMIC_SNAPSHOT_SCHEMA_VERSION);
  assert.equal(persisted.contentSha256, snapshot.contentSha256);
});

test("CLI 参数默认限制抓取规模，并验证学科、认证与数值边界", () => {
  const parsed = parseOpenAcademicFetchArgs(["--subject", "economics,philosophy,economics", "--per-page", "25"], {
    OPENALEX_MAILTO: "research@example.edu"
  });
  assert.deepEqual(parsed.subjectSlugs, ["economics", "philosophy"]);
  assert.equal(parsed.maxPages, 1);
  assert.equal(parsed.perPage, 25);
  assert.throws(() => parseOpenAcademicFetchArgs(["--subject", "unknown"], { OPENALEX_MAILTO: "research@example.edu" }), /Unknown subject/);
  assert.throws(() => parseOpenAcademicFetchArgs([], {}), /OPENALEX_API_KEY.*OPENALEX_MAILTO/);
  assert.throws(() => parseOpenAcademicFetchArgs(["--per-page", "101"], { OPENALEX_MAILTO: "research@example.edu" }), /1 to 100/);
});
