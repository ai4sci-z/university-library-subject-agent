import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readWorkingTreeStatus } from "./run-browser-compatibility.mjs";
import { collectTenderMaterialInventory, inspectBrowserEvidence, inspectChecksumManifest, inspectTenderCatalog, inspectWorkingTree, parseGitStatus } from "./verify-tender-materials.mjs";

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "tender-materials-"));
  for (let index = 1; index <= 25; index += 1) {
    const id = `SW-${String(index).padStart(2, "0")}`;
    const folder = path.join(root, `2.${index}_${id}_fixture`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "00_原条款与材料清单.md"), "采购要求\n响应证明材料\n核验/验收方式\n");
    writeFileSync(path.join(folder, "01_当前实现与补证状态.md"), `# ${id}\n`);
    const docxRoot = path.join(folder, ".docx-fixture");
    mkdirSync(path.join(docxRoot, "word"), { recursive: true });
    writeFileSync(path.join(docxRoot, "[Content_Types].xml"), "<Types/>\n");
    writeFileSync(path.join(docxRoot, "word/document.xml"), `<w:document>${id} 原始要求 我们须提交 当前证明说明 已整理附件 缺件</w:document>\n`);
    execFileSync("zip", ["-q", "-X", "response.docx", "[Content_Types].xml", "word/document.xml"], { cwd: docxRoot });
    renameSync(path.join(docxRoot, "response.docx"), path.join(folder, `${id}_响应证明材料.docx`));
    rmSync(docxRoot, { recursive: true, force: true });
  }
  return root;
}

test("tender material inventory accepts all 25 complete SW folders", () => {
  const result = collectTenderMaterialInventory(makeFixture());
  assert.equal(result.passed, true);
  assert.equal(result.actualCount, 25);
  assert.deepEqual(result.failures, []);
});

test("tender material inventory rejects a missing response document", () => {
  const root = makeFixture();
  const file = path.join(root, "2.1_SW-01_fixture", "SW-01_响应证明材料.docx");
  writeFileSync(file, Buffer.from("not-a-docx"));
  const result = collectTenderMaterialInventory(root);
  assert.equal(result.passed, false);
  assert.ok(result.failures.includes("2.1_SW-01_fixture:SW-01_响应证明材料.docx_invalid"));
});

test("tender material inventory reports a broken relative evidence path", () => {
  const root = makeFixture();
  appendFileSync(path.join(root, "2.1_SW-01_fixture", "01_当前实现与补证状态.md"), "\n[失效附件](./missing-proof.md)\n");
  const result = collectTenderMaterialInventory(root);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(value => value.endsWith("01_当前实现与补证状态.md -> ./missing-proof.md")));
});

test("tender material inventory rejects an unqualified procurement acceptance claim", () => {
  const root = makeFixture();
  appendFileSync(path.join(root, "2.1_SW-01_fixture", "01_当前实现与补证状态.md"), "\n已经满足采购要求。\n");
  const result = collectTenderMaterialInventory(root);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(value => value.includes(":unqualified_strong_claim:")));
});

test("candidate gate treats porcelain changes and untracked files as dirty", () => {
  assert.deepEqual(parseGitStatus(" M frontend/src/App.tsx\n?? qa/private.log\n"), [
    " M frontend/src/App.tsx",
    "?? qa/private.log"
  ]);
  assert.deepEqual(inspectWorkingTree("/tmp/not-used", " M source.ts\n"), {
    clean: false,
    entries: [" M source.ts"]
  });
  assert.deepEqual(inspectWorkingTree("/tmp/not-used", ""), { clean: true, entries: [] });
});

test("formal material inventory rejects an unqualified external temporary path", () => {
  const root = makeFixture();
  appendFileSync(path.join(root, "2.1_SW-01_fixture", "01_当前实现与补证状态.md"), "\n[临时截图](/private/tmp/proof.png)\n");
  const result = collectTenderMaterialInventory(root);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(value => value.includes(":external_temporary_path")));
});

test("historical temporary paths are still rejected from formal materials", () => {
  const root = makeFixture();
  appendFileSync(path.join(root, "2.1_SW-01_fixture", "01_当前实现与补证状态.md"), "\n旧路径 /tmp/old-run.log 已不存在，不能作为证明材料。\n");
  const result = collectTenderMaterialInventory(root);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(value => value.includes(":external_temporary_path")));
});

test("browser evidence fails when the current worktree or source differs from the run", () => {
  const repositoryRoot = mkdtempSync(path.join(tmpdir(), "browser-evidence-"));
  try {
    mkdirSync(path.join(repositoryRoot, "qa/evidence/browser-compatibility-20261004"), { recursive: true });
    writeFileSync(path.join(repositoryRoot, "tracked.txt"), "before\n");
    execFileSync("git", ["init", "-q"], { cwd: repositoryRoot });
    execFileSync("git", ["add", "tracked.txt"], { cwd: repositoryRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: repositoryRoot });
    const baseline = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).trim();
    const folder = path.join(repositoryRoot, "qa/evidence/browser-compatibility-20261004");
    writeFileSync(path.join(folder, "summary.json"), JSON.stringify({ baseline }));
    writeFileSync(path.join(folder, "inventory.json"), JSON.stringify({
      capturedAt: "2026-10-04T02:00:00.000Z",
      browsers: [{ id: "chrome", status: "available", version: "154.0.0" }]
    }));
    writeFileSync(path.join(folder, "source-sha256.json"), JSON.stringify({ files: [{
      path: "tracked.txt",
      sha256: createHash("sha256").update("before\n").digest("hex")
    }] }));
    writeFileSync(path.join(repositoryRoot, "tracked.txt"), "after\n");

    const audit = inspectBrowserEvidence(repositoryRoot);
    assert.equal(audit.status, "invalid");
    assert.equal(audit.workingTreeClean, false);
    assert.ok(audit.failures.some(value => value.code === "browser_evidence_candidate_drift"));
    assert.ok(audit.failures.some(value => value.code === "browser_evidence_worktree_dirty"));
  } finally {
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
});

test("browser runner records untracked files as a non-clean candidate", () => {
  const repositoryRoot = mkdtempSync(path.join(tmpdir(), "browser-runner-git-"));
  try {
    writeFileSync(path.join(repositoryRoot, "tracked.txt"), "tracked\n");
    execFileSync("git", ["init", "-q"], { cwd: repositoryRoot });
    execFileSync("git", ["add", "tracked.txt"], { cwd: repositoryRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: repositoryRoot });
    assert.equal(readWorkingTreeStatus(repositoryRoot).clean, true);
    writeFileSync(path.join(repositoryRoot, "untracked.txt"), "candidate evidence\n");
    const status = readWorkingTreeStatus(repositoryRoot);
    assert.equal(status.clean, false);
    assert.deepEqual(status.entries, ["?? untracked.txt"]);
  } finally {
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
});

test("checksum manifest validation detects stale and unlisted material files", () => {
  const root = mkdtempSync(path.join(tmpdir(), "checksum-manifest-"));
  try {
    writeFileSync(path.join(root, "proof.txt"), "original\n");
    const digest = createHash("sha256").update("original\n").digest("hex");
    writeFileSync(path.join(root, "SHA256SUMS.txt"), `${digest}  proof.txt\n`);
    assert.deepEqual(inspectChecksumManifest(root), {
      valid: true,
      entryCount: 1,
      fileCount: 1,
      failures: []
    });
    writeFileSync(path.join(root, "proof.txt"), "changed\n");
    writeFileSync(path.join(root, "unlisted.txt"), "unlisted\n");
    const audit = inspectChecksumManifest(root);
    assert.equal(audit.valid, false);
    assert.ok(audit.failures.includes("SHA256SUMS.txt:hash_mismatch:proof.txt"));
    assert.ok(audit.failures.includes("SHA256SUMS.txt:unlisted_file:unlisted.txt"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("catalog validation binds each listed item to a real folder and response file", () => {
  const root = mkdtempSync(path.join(tmpdir(), "tender-catalog-"));
  try {
    mkdirSync(path.join(root, "2.1_SW-01_fixture"), { recursive: true });
    writeFileSync(path.join(root, "2.1_SW-01_fixture", "SW-01_响应证明材料.docx"), "fixture");
    writeFileSync(path.join(root, "逐项目录.csv"), "条款编号,原文标题,文件夹,Word文件,已有附件数,仍需补证\nSW-01,title,2.1_SW-01_fixture,2.1_SW-01_fixture/SW-01_响应证明材料.docx,0,待补\n");
    assert.deepEqual(inspectTenderCatalog(root, ["SW-01"]), { valid: true, rowCount: 1, failures: [] });
    writeFileSync(path.join(root, "逐项目录.csv"), "条款编号,原文标题,文件夹,Word文件,已有附件数,仍需补证\nSW-01,title,../outside,../outside/proof.docx,0,待补\n");
    const audit = inspectTenderCatalog(root, ["SW-01"]);
    assert.equal(audit.valid, false);
    assert.ok(audit.failures.includes("逐项目录.csv:missing_directory:../outside"));
    assert.ok(audit.failures.includes("逐项目录.csv:missing_response:../outside/proof.docx"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
