import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildSyntheticGoldQueries,
  estimateSyntheticDocumentCount,
  getSyntheticCorpusFixture,
  hashSyntheticDocuments,
  iterateSyntheticDocuments,
  syntheticCorpusFixtures
} from "../src/lib/synthetic-research-corpus.ts";

test("合成语料 fixture 与评测契约的三级规模一致", () => {
  assert.deepEqual([...new Set(syntheticCorpusFixtures.map((item) => item.scaleTier))], ["100k", "1m", "10m"]);
  assert.equal(getSyntheticCorpusFixture("synthetic-single-book-100k-v1").targetChars, 100_000);
  assert.equal(getSyntheticCorpusFixture("synthetic-multi-volume-1m-v1").targetChars, 1_000_000);
  assert.equal(getSyntheticCorpusFixture("synthetic-multi-document-10m-v1").targetChars, 10_000_000);
});

test("十万字符语料精确生成且不需要单个超长文档", () => {
  const fixture = getSyntheticCorpusFixture("synthetic-single-book-100k-v1");
  const documents = [...iterateSyntheticDocuments(fixture)];
  assert.equal(documents.length, estimateSyntheticDocumentCount(fixture));
  assert.equal(documents.reduce((sum, item) => sum + item.content.length, 0), fixture.targetChars);
  assert.ok(documents.every((item) => item.content.length <= 16_000));
});

test("金标事实、冲突和尾部锚点均指向实际文档", () => {
  const fixture = getSyntheticCorpusFixture("synthetic-single-book-100k-v1");
  const documents = [...iterateSyntheticDocuments(fixture)];
  const byId = new Map(documents.map((item) => [item.id, item.content]));
  for (const query of buildSyntheticGoldQueries(fixture)) {
    for (const id of query.relevantDocumentIds) assert.ok(byId.has(id), `${query.id} 指向不存在的 ${id}`);
    for (const fact of query.expectedFacts) {
      assert.ok(query.relevantDocumentIds.some((id) => byId.get(id)?.includes(fact)), `${query.id} 的金标事实未写入相关文档`);
    }
  }
});

test("同一 fixture 生成哈希稳定且不同规模哈希不同", () => {
  const small = getSyntheticCorpusFixture("synthetic-single-book-100k-v1");
  const oneMillion = getSyntheticCorpusFixture("synthetic-multi-volume-1m-v1");
  assert.equal(hashSyntheticDocuments(small), hashSyntheticDocuments(small));
  assert.notEqual(hashSyntheticDocuments(small), hashSyntheticDocuments(oneMillion));
});

test("增量 fixture 的后百分之二十文档标记为 append", () => {
  const fixture = getSyntheticCorpusFixture("synthetic-incremental-1m-v1");
  const documents = [...iterateSyntheticDocuments(fixture)];
  const appendCount = documents.filter((item) => item.phase === "append").length;
  assert.equal(appendCount, documents.length - Math.floor(documents.length * 0.8));
  assert.ok(documents.slice(0, Math.floor(documents.length * 0.8)).every((item) => item.phase === "base"));
});

test("生成基线的字符数、分片数和 SHA-256 与当前生成器一致", () => {
  const baseline = JSON.parse(readFileSync(new URL("../samples/eval/research-agent/corpus-generation-baseline.json", import.meta.url), "utf8")) as {
    scope: string;
    results: Array<{ fixtureId: string; actualChars: number; documentCount: number; contentSha256: string }>;
  };
  assert.equal(baseline.scope, "generation_only_not_product_ingestion");
  assert.equal(baseline.results.length, syntheticCorpusFixtures.length);
  for (const result of baseline.results) {
    const fixture = getSyntheticCorpusFixture(result.fixtureId);
    assert.equal(result.actualChars, fixture.targetChars);
    assert.equal(result.documentCount, estimateSyntheticDocumentCount(fixture));
    assert.equal(result.contentSha256, hashSyntheticDocuments(fixture));
  }
});
