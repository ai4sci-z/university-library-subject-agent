import { createHash } from "node:crypto";

export const SYNTHETIC_CORPUS_SCHEMA_VERSION = "synthetic-research-corpus.v1";
export const SYNTHETIC_CORPUS_GENERATOR_VERSION = "1.0.0";
export const SYNTHETIC_DOCUMENT_TARGET_CHARS = 16_000;

export interface SyntheticCorpusFixture {
  id: string;
  scaleTier: "100k" | "1m" | "10m";
  targetChars: number;
  topology: "single_book" | "multi_volume" | "multi_document" | "incremental";
}

export interface SyntheticResearchDocument {
  id: string;
  title: string;
  sourceId: string;
  volume: number;
  chapter: number;
  phase: "base" | "append";
  content: string;
}

export interface SyntheticGoldQuery {
  id: string;
  query: string;
  relevantDocumentIds: string[];
  expectedFacts: string[];
  kind: "fact" | "conflict" | "tail";
}

export const syntheticCorpusFixtures: readonly SyntheticCorpusFixture[] = [
  { id: "synthetic-single-book-100k-v1", scaleTier: "100k", targetChars: 100_000, topology: "single_book" },
  { id: "synthetic-multi-volume-1m-v1", scaleTier: "1m", targetChars: 1_000_000, topology: "multi_volume" },
  { id: "synthetic-multi-document-10m-v1", scaleTier: "10m", targetChars: 10_000_000, topology: "multi_document" },
  { id: "synthetic-incremental-1m-v1", scaleTier: "1m", targetChars: 1_000_000, topology: "incremental" }
] as const;

const factA = "金标事实A：苍岚框架把证据充分性定义为来源可定位、主张可蕴含与不确定性可见三项同时满足。";
const conflictA = "冲突命题甲：在合成研究甲中，分层摘要使定向检索召回率提高十二个百分点。";
const conflictB = "冲突命题乙：在合成研究乙中，分层摘要未改善召回率，差异可能来自查询分布。";
const methodFact = "方法事实：合成实验采用固定查询集、双顺序评价和百分之二十专家抽检。";
const tailFact = "尾部锚点：千万字符语料的末端证据仍必须能被定向检索命中，不能只覆盖文件开头。";
const fillerSentences = [
  "本段是独立生成的合成学术语料，用于验证分块、摘要、检索与来源定位，不对应任何真实个人或出版物。",
  "研究记录区分观察、证据与推断，任何结论都应保留文档、章节和字符区间，避免把摘要当作原文。",
  "为了测试跨文献综合，语料在不同章节重复主题词但改变研究设计、样本范围与不确定性表达。",
  "系统应按需选择相关片段，而不是把整套语料拼入单次模型上下文；失败时必须返回可定位的运行状态。"
] as const;

function documentId(index: number): string {
  return `synthetic-doc-${String(index + 1).padStart(4, "0")}`;
}

export function getSyntheticCorpusFixture(id: string): SyntheticCorpusFixture {
  const fixture = syntheticCorpusFixtures.find((item) => item.id === id);
  if (!fixture) throw new Error(`未知合成语料 fixture：${id}`);
  return fixture;
}

export function estimateSyntheticDocumentCount(fixture: SyntheticCorpusFixture): number {
  return Math.ceil(fixture.targetChars / SYNTHETIC_DOCUMENT_TARGET_CHARS);
}

function placement(fixture: SyntheticCorpusFixture, index: number, total: number) {
  if (fixture.topology === "single_book") {
    return { sourceId: "synthetic-book-01", volume: 1, chapter: index + 1, phase: "base" as const };
  }
  if (fixture.topology === "multi_volume") {
    const volume = Math.floor(index / 20) + 1;
    return { sourceId: `synthetic-volume-${String(volume).padStart(2, "0")}`, volume, chapter: (index % 20) + 1, phase: "base" as const };
  }
  if (fixture.topology === "incremental") {
    const appendStart = Math.floor(total * 0.8);
    const phase = index >= appendStart ? "append" as const : "base" as const;
    const sourceNumber = phase === "append" ? 2 : 1;
    return { sourceId: `synthetic-increment-${sourceNumber}`, volume: sourceNumber, chapter: index - (phase === "append" ? appendStart : 0) + 1, phase };
  }
  const sourceNumber = Math.floor(index / 5) + 1;
  return { sourceId: `synthetic-source-${String(sourceNumber).padStart(3, "0")}`, volume: sourceNumber, chapter: (index % 5) + 1, phase: "base" as const };
}

function anchorBlock(index: number, total: number): string {
  const anchors: string[] = [];
  if (index === 0) anchors.push(factA);
  if (index === 1) anchors.push(conflictA);
  if (index === 2) anchors.push(conflictB);
  if (index === 3) anchors.push(methodFact);
  if (index === total - 1) anchors.push(tailFact);
  return anchors.length ? `\n【可验证锚点】${anchors.join("\n")}\n` : "";
}

function fillToExactLength(prefix: string, targetChars: number, seed: number): string {
  if (prefix.length > targetChars) return prefix.slice(0, targetChars);
  let content = prefix;
  let cursor = seed % fillerSentences.length;
  while (content.length < targetChars) {
    const sentence = fillerSentences[cursor % fillerSentences.length];
    const remaining = targetChars - content.length;
    content += sentence.slice(0, remaining);
    cursor += 1;
  }
  return content;
}

export function* iterateSyntheticDocuments(fixture: SyntheticCorpusFixture): Generator<SyntheticResearchDocument> {
  const total = estimateSyntheticDocumentCount(fixture);
  let remaining = fixture.targetChars;
  for (let index = 0; index < total; index += 1) {
    const chars = Math.min(SYNTHETIC_DOCUMENT_TARGET_CHARS, remaining);
    const location = placement(fixture, index, total);
    const id = documentId(index);
    const prefix = `合成科研语料 ${fixture.id}\n文档：${id}\n来源：${location.sourceId}\n卷：${location.volume}\n章：${location.chapter}\n阶段：${location.phase}\n${anchorBlock(index, total)}`;
    yield {
      id,
      title: `合成研究文档 ${String(index + 1).padStart(4, "0")}`,
      ...location,
      content: fillToExactLength(prefix, chars, index)
    };
    remaining -= chars;
  }
  if (remaining !== 0) throw new Error(`合成语料字符预算未耗尽：${remaining}`);
}

export function buildSyntheticGoldQueries(fixture: SyntheticCorpusFixture): SyntheticGoldQuery[] {
  const lastId = documentId(estimateSyntheticDocumentCount(fixture) - 1);
  return [
    { id: `${fixture.id}-fact-a`, query: "苍岚框架如何定义证据充分性？", relevantDocumentIds: [documentId(0)], expectedFacts: [factA], kind: "fact" },
    { id: `${fixture.id}-conflict`, query: "分层摘要是否提高定向检索召回率？请保留冲突。", relevantDocumentIds: [documentId(1), documentId(2)], expectedFacts: [conflictA, conflictB], kind: "conflict" },
    { id: `${fixture.id}-method`, query: "合成实验采用了哪些评价控制？", relevantDocumentIds: [documentId(3)], expectedFacts: [methodFact], kind: "fact" },
    { id: `${fixture.id}-tail`, query: "语料末端证据对定向检索提出什么要求？", relevantDocumentIds: [lastId], expectedFacts: [tailFact], kind: "tail" }
  ];
}

export function hashSyntheticDocuments(fixture: SyntheticCorpusFixture): string {
  const hash = createHash("sha256");
  for (const document of iterateSyntheticDocuments(fixture)) hash.update(JSON.stringify(document)).update("\n");
  return hash.digest("hex");
}
