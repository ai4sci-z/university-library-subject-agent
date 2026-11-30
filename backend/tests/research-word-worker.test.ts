import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  manuscriptTextToWordBlocks,
  parsedWordToProposal,
  renderedTextContainsExpectedTitle,
  runOneResearchWordJob,
  type ResearchWordWorkerDependencies
} from "../src/lib/research-word-worker.ts";
import { generateResearchWordExport, RESEARCH_WORD_EXPORT_GENERATOR_VERSION } from "../src/lib/research-word-export.ts";
import type { ResearchWordJobRow } from "../src/lib/research-word-store.ts";
import { manuscriptContentHash } from "../src/lib/manuscript-sections.ts";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const gates = {
  package: { status: "passed" as const, resultHash: hash("package") },
  reopen: { status: "passed" as const, resultHash: hash("reopen") },
  render: { status: "passed" as const, resultHash: hash("render"), pageCount: 2, warningCount: 0 }
};

test("render title gate ignores extractor line-wrap whitespace but not missing glyphs", () => {
  assert.equal(renderedTextContainsExpectedTitle(
    "Word真实闭环-1786326851145-\n文稿\n引言与方法",
    "Word真实闭环-1786326851145-文稿"
  ), true);
  assert.equal(renderedTextContainsExpectedTitle("只有正文，没有标题", "目标论文标题"), false);
  assert.equal(renderedTextContainsExpectedTitle("正文仍然存在", ""), true);
  assert.equal(renderedTextContainsExpectedTitle(" \n\t ", ""), false);
});

function fakeJob(direction: "export" | "import"): ResearchWordJobRow {
  return {
    id: direction === "export" ? 11 : 12,
    publicId: direction === "export" ? "10000000-0000-4000-8000-000000000011" : "10000000-0000-4000-8000-000000000012",
    projectId: 1,
    manuscriptId: 2,
    revisionId: 3,
    revisionContentHash: hash("revision"),
    artifactId: 4,
    direction,
    sourceKind: direction === "export" ? "manuscript_revision" : "uploaded_docx",
    status: "running",
    phase: "prepare",
    version: 2,
    requestKey: `request-${direction}`,
    inputHash: hash(`input-${direction}`),
    attempt: 1,
    maxAttempts: 2,
    nextAttemptAt: null,
    leaseOwner: "worker-test",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    heartbeatAt: new Date(),
    inputStorageProvider: direction === "import" ? "local" : null,
    inputStorageBucket: direction === "import" ? "research-objects" : null,
    inputStorageKey: direction === "import" ? `sha256/${"a".repeat(2)}/${"a".repeat(64)}` : null,
    inputObjectSha256: direction === "import" ? "a".repeat(64) : null,
    inputByteSize: direction === "import" ? 1 : null,
    inputMimeType: direction === "import" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : null,
    inputFilename: direction === "import" ? "import.docx" : null,
    generatorVersion: RESEARCH_WORD_EXPORT_GENERATOR_VERSION,
    presetVersion: "academic-manuscript-v1",
    schemaVersion: "research-word-export-v1",
    equationPolicy: "escaped-text-placeholder-v1",
    toolchainVersion: "docx+libreoffice-v1",
    packageGateStatus: null,
    packageGateResultHash: null,
    reopenGateStatus: null,
    reopenGateResultHash: null,
    renderGateStatus: null,
    renderGateResultHash: null,
    outputProposalId: null,
    errorCode: null,
    errorMessage: null,
    createdBy: 9,
    startedAt: new Date(),
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date()
  };
}

function generatedDocx() {
  return generateResearchWordExport({
    revision: {
      projectPublicId: "00000000-0000-4000-8000-000000000001",
      manuscriptPublicId: "00000000-0000-4000-8000-000000000002",
      revisionPublicId: "00000000-0000-4000-8000-000000000003",
      revisionNumber: 1,
      revisionContentHash: hash("revision"),
      title: "Word 往返测试",
      sections: [{
        sectionKey: "section_intro",
        heading: "引言",
        level: 1,
        sortOrder: 0,
        blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "导入只能形成待审提案。" }] }]
      }]
    },
    references: [],
    provenance: { pipelineVersion: "test-v1", sourceSnapshotHashes: [] }
  }, {
    now: () => new Date("2026-08-10T00:00:00.000Z"),
    uuid: () => "00000000-0000-4000-8000-000000000004"
  });
}

test("manuscript plaintext is mapped to bounded semantic Word blocks", () => {
  const blocks = manuscriptTextToWordBlocks([
    "普通段落。", "", "- 要点一", "- 要点二", "", "1. 步骤一", "2. 步骤二", "",
    "```python", "print('safe')", "```", "", "| 指标 | 数值 |", "| --- | --- |", "| 准确率 | 0.98 |", "", "$$E=mc^2$$"
  ].join("\n"));
  assert.deepEqual(blocks.map((block) => block.kind), [
    "paragraph", "bullet_list", "numbered_list", "code", "table", "equation"
  ]);
  const table = blocks.find((block) => block.kind === "table");
  assert.equal(table?.columns.reduce((sum, column) => sum + column.widthDxa, 0), 9_360);
});

test("Word export worker publishes only the exact generated package after gates", async () => {
  const job = fakeJob("export");
  let completed = false;
  let storedBytes: Buffer | null = null;
  const stages: string[] = [];
  const dependencies: ResearchWordWorkerDependencies = {
    claimExport: async () => job,
    claimImport: async () => null,
    loadExport: async () => ({
      job,
      manuscript: { id: 2, title: "测试论文" },
      revision: { id: 3, revisionNo: 1, contentHash: job.revisionContentHash },
      sections: [{ sectionKey: "section_intro", heading: "引言", level: 1, sortOrder: 0, content: "可靠导出。" }]
    } as never),
    loadImport: async () => { throw new Error("unexpected import"); },
    renew: async () => true,
    reserveExport: async (input) => {
      stages.push("reserved");
      assert.equal(input.expectedVersion, job.version);
      assert.equal(input.stored.sha256, input.manifest.packageSha256);
      assert.deepEqual(input.gates, gates);
      return { id: 77 } as never;
    },
    finalizeExport: async (input) => {
      stages.push("finalized");
      completed = true;
      assert.equal(input.versionId, 77);
      return {} as never;
    },
    completeImport: async () => { throw new Error("unexpected import completion"); },
    fail: async (input) => { throw new Error(`unexpected failure:${input.errorCode}`); },
    readObject: async () => { throw new Error("unexpected read"); },
    prepareObject: async ({ sourcePath, originalFilename }) => {
      const { readFile } = await import("node:fs/promises");
      storedBytes = await readFile(sourcePath);
      const sha256 = hash(storedBytes);
      return {
        objectKey: `sha256/${sha256.slice(0, 2)}/${sha256}`,
        sha256,
        byteSize: storedBytes.length,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        detectedFormat: "docx",
        originalFilename,
        publish: async () => {
          stages.push("published");
          return {
            objectKey: `sha256/${sha256.slice(0, 2)}/${sha256}`,
            sha256,
            byteSize: storedBytes!.length,
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            detectedFormat: "docx",
            originalFilename,
            created: true
          };
        }
      };
    },
    render: async ({ bytes, expectedTitle }) => {
      assert.equal(expectedTitle, "测试论文");
      assert.ok(bytes.length > 1_000);
      return gates;
    }
  };
  assert.equal(await runOneResearchWordJob({ owner: "worker-test", dependencies, leaseMs: 10_000 }), "completed");
  assert.equal(completed, true);
  assert.ok(storedBytes && storedBytes.length > 1_000);
  assert.deepEqual(stages, ["reserved", "published", "finalized"]);
});

test("Word export reservation failure leaves the object directory untouched", async () => {
  const job = fakeJob("export");
  let published = false;
  let failed = false;
  const dependencies: ResearchWordWorkerDependencies = {
    claimExport: async () => job,
    claimImport: async () => null,
    loadExport: async () => ({
      job,
      manuscript: { id: 2, title: "事务失败论文" },
      revision: { id: 3, revisionNo: 1, contentHash: job.revisionContentHash },
      sections: [{ sectionKey: "section_intro", heading: "引言", level: 1, sortOrder: 0, content: "不得先落对象。" }]
    } as never),
    loadImport: async () => { throw new Error("unexpected import"); },
    renew: async () => true,
    reserveExport: async () => { throw new Error("FORCED_EXPORT_DB_FAILURE"); },
    finalizeExport: async () => { throw new Error("unexpected finalize"); },
    completeImport: async () => { throw new Error("unexpected import completion"); },
    fail: async () => { failed = true; return "failed"; },
    readObject: async () => { throw new Error("unexpected read"); },
    prepareObject: async ({ sourcePath, originalFilename }) => {
      const bytes = await (await import("node:fs/promises")).readFile(sourcePath);
      const sha256 = hash(bytes);
      return {
        objectKey: `sha256/${sha256.slice(0, 2)}/${sha256}`,
        sha256, byteSize: bytes.length,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        detectedFormat: "docx", originalFilename,
        publish: async () => {
          published = true;
          throw new Error("publish must not run");
        }
      };
    },
    render: async () => gates
  };
  assert.equal(await runOneResearchWordJob({ owner: "worker-test", dependencies, leaseMs: 10_000 }), "failed");
  assert.equal(failed, true);
  assert.equal(published, false, "DB reservation failure must happen before immutable publication");
});

test("Word import worker creates a proposal payload and never exposes a revision write hook", async () => {
  const generated = generatedDocx();
  const job = { ...fakeJob("import"), inputObjectSha256: generated.sha256, inputByteSize: generated.bytes.length };
  let proposal: Parameters<ResearchWordWorkerDependencies["completeImport"]>[0]["proposal"] | null = null;
  const dependencies: ResearchWordWorkerDependencies = {
    claimExport: async () => null,
    claimImport: async () => job,
    loadExport: async () => { throw new Error("unexpected export"); },
    loadImport: async () => ({
      job,
      object: {
        objectKey: `sha256/${generated.sha256.slice(0, 2)}/${generated.sha256}`,
        sha256: generated.sha256,
        byteSize: generated.bytes.length,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename: "外部修订.docx"
      }
    }),
    renew: async () => true,
    reserveExport: async () => { throw new Error("unexpected export reservation"); },
    finalizeExport: async () => { throw new Error("unexpected export finalization"); },
    completeImport: async (input) => {
      proposal = input.proposal;
      assert.equal(input.expectedVersion, job.version);
      return { proposalId: 99, proposalPublicId: null };
    },
    fail: async () => { throw new Error("unexpected failure"); },
    readObject: async () => generated.bytes,
    prepareObject: async () => { throw new Error("unexpected prepare"); },
    render: async ({ expectedTitle }) => {
      assert.equal(expectedTitle, "");
      return gates;
    }
  };
  assert.equal(await runOneResearchWordJob({
    owner: "worker-test", dependencies, leaseMs: 10_000, preferImport: true
  }), "completed");
  assert.ok(proposal);
  assert.match(proposal!.title, /Word 导入提案/);
  assert.ok(proposal!.sections.some((section) => section.heading === "引言"));
  assert.equal(proposal!.contentHash, manuscriptContentHash(proposal!.sections));
});

test("parsed Word content canonicalizes into immutable proposal sections", async () => {
  const generated = generatedDocx();
  const { parseResearchSourceAsync } = await import("../src/lib/research-ingestion-parser.ts");
  const parsed = await parseResearchSourceAsync({
    bytes: generated.bytes,
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  });
  const proposal = parsedWordToProposal({ filename: "往返.docx", parsed });
  const introduction = proposal.sections.find((section) => section.heading === "引言");
  assert.ok(introduction);
  assert.match(introduction!.content, /导入只能形成待审提案/);
});
