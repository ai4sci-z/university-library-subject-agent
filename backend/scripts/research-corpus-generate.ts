import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildSyntheticGoldQueries,
  estimateSyntheticDocumentCount,
  getSyntheticCorpusFixture,
  iterateSyntheticDocuments,
  SYNTHETIC_CORPUS_GENERATOR_VERSION,
  SYNTHETIC_CORPUS_SCHEMA_VERSION
} from "../src/lib/synthetic-research-corpus.js";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const fixtureId = option("--fixture");
if (!fixtureId) throw new Error("缺少 --fixture；请使用 manifest 中登记的合成 fixture id");
const fixture = getSyntheticCorpusFixture(fixtureId);
const backendRoot = resolve(import.meta.dirname, "..");
const outputRoot = resolve(option("--out") ?? resolve(backendRoot, "eval-results/corpora"));
const outputDirectory = resolve(outputRoot, fixture.id);
const documentsFile = resolve(outputDirectory, "documents.jsonl");
const queriesFile = resolve(outputDirectory, "gold-queries.jsonl");
const manifestFile = resolve(outputDirectory, "manifest.json");

if ([documentsFile, queriesFile, manifestFile].some((file) => existsSync(file))) {
  throw new Error(`输出已存在，拒绝覆盖：${outputDirectory}`);
}
mkdirSync(outputDirectory, { recursive: true });

const temporaryDocuments = `${documentsFile}.tmp-${process.pid}`;
const temporaryQueries = `${queriesFile}.tmp-${process.pid}`;
const startedAt = performance.now();
const hash = createHash("sha256");
let actualChars = 0;
let documentCount = 0;
const descriptor = openSync(temporaryDocuments, "wx");
try {
  for (const document of iterateSyntheticDocuments(fixture)) {
    const line = `${JSON.stringify(document)}\n`;
    writeSync(descriptor, line, undefined, "utf8");
    hash.update(line);
    actualChars += document.content.length;
    documentCount += 1;
  }
} finally {
  closeSync(descriptor);
}

const queries = buildSyntheticGoldQueries(fixture);
writeFileSync(temporaryQueries, `${queries.map((item) => JSON.stringify(item)).join("\n")}\n`, { encoding: "utf8", flag: "wx" });
renameSync(temporaryDocuments, documentsFile);
renameSync(temporaryQueries, queriesFile);

const elapsedMs = Math.max(1, performance.now() - startedAt);
const corpusManifest = {
  schemaVersion: SYNTHETIC_CORPUS_SCHEMA_VERSION,
  generatorVersion: SYNTHETIC_CORPUS_GENERATOR_VERSION,
  fixture,
  documentCount,
  expectedDocumentCount: estimateSyntheticDocumentCount(fixture),
  actualChars,
  contentSha256: hash.digest("hex"),
  goldQueryCount: queries.length
};
writeFileSync(manifestFile, `${JSON.stringify(corpusManifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });

if (actualChars !== fixture.targetChars) throw new Error(`字符数不一致：${actualChars} != ${fixture.targetChars}`);
if (documentCount !== corpusManifest.expectedDocumentCount) throw new Error("文档数与估算不一致");
const charsPerSecond = Math.round((actualChars / elapsedMs) * 1_000);
console.log(JSON.stringify({ outputDirectory, ...corpusManifest, elapsedMs: Math.round(elapsedMs), charsPerSecond }));
