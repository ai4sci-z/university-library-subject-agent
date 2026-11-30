import assert from "node:assert/strict";
import { test } from "node:test";
import { contentHash, fetchCrossrefWork, normalizeCrossrefWork, normalizeDoi } from "../src/lib/scholarly-source.ts";

const work = {
  DOI: "https://doi.org/10.1234/Example.1",
  URL: "https://doi.org/10.1234/example.1",
  title: ["A real source record"],
  type: "journal-article",
  author: [
    { given: "Ada", family: "Lovelace", ORCID: "https://orcid.org/0000-0000-0000-0001", affiliation: [{ name: "Analytical Society" }] },
    { family: "Only-family", affiliation: [] }
  ],
  published: { "date-parts": [[2025, 2, 3]] },
  "container-title": ["Journal of Reproducible Metadata"],
  publisher: "Example Publisher",
  subject: ["Metadata"],
  license: [{ URL: "https://creativecommons.org/licenses/by/4.0/" }],
  "is-referenced-by-count": 12,
  abstract: "This field must not be copied into the metadata snapshot."
};

test("DOI 规范化去掉 resolver、大小写与尾部标点", () => {
  assert.equal(normalizeDoi(" DOI: https://doi.org/10.1234/Example.1. "), "10.1234/example.1");
  assert.throws(() => normalizeDoi("not-a-doi"), /DOI 格式无效/);
});
test("Crossref 记录只保存可追溯书目字段，不复制摘要或编造缺失信息", () => {
  const normalized = normalizeCrossrefWork(work);
  assert.equal(normalized.title, "A real source record");
  assert.equal(normalized.publicationYear, 2025);
  assert.deepEqual(normalized.authors, [
    { name: "Ada Lovelace", orcid: "0000-0000-0000-0001", affiliations: ["Analytical Society"] },
    { name: "Only-family", orcid: null, affiliations: [] }
  ]);
  assert.equal("abstract" in normalized.snapshot.payload, false);
  assert.equal(JSON.stringify(normalized.snapshot.payload).includes("must not be copied"), false);
  assert.match(normalized.snapshot.contentHash, /^[a-f0-9]{64}$/);

  const incomplete = normalizeCrossrefWork({ DOI: "10.1234/no-author", title: ["No author"] });
  assert.deepEqual(incomplete.authors, []);
  assert.equal(incomplete.publicationYear, null);
  assert.equal(incomplete.license, null);
  assert.equal(incomplete.metadata.publisher, null);
});

test("内容哈希不受对象键顺序影响但能检测内容变化", () => {
  assert.equal(contentHash({ a: 1, b: [2, 3] }), contentHash({ b: [2, 3], a: 1 }));
  assert.notEqual(contentHash({ a: 1 }), contentHash({ a: 2 }));
});

test("Crossref 429 尊重重试链，网络错误可恢复，404 不盲目重试", async () => {
  let calls = 0;
  const delays: number[] = [];
  const recovered = await fetchCrossrefWork("10.1234/example.1", {
    retries: 3,
    sleep: async (milliseconds) => { delays.push(milliseconds); },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("busy", { status: 429, headers: { "retry-after": "1" } });
      if (calls === 2) throw new Error("socket reset");
      return Response.json({ message: work });
    }
  });
  assert.equal(recovered.doi, "10.1234/example.1");
  assert.equal(calls, 3);
  assert.equal(delays[0], 1_000);
  assert.ok(delays[1]! >= 800);

  let notFoundCalls = 0;
  await assert.rejects(fetchCrossrefWork("10.1234/missing", {
    fetchImpl: async () => { notFoundCalls += 1; return new Response("missing", { status: 404 }); },
    sleep: async () => undefined
  }), /未找到/);
  assert.equal(notFoundCalls, 1);
});
