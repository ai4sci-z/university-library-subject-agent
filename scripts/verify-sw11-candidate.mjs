#!/usr/bin/env node

import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evidenceDirectory = resolve(root, "qa/evidence/sw11-community-freshness-20261001");
const evidenceRelativeDirectory = "qa/evidence/sw11-community-freshness-20261001";
const implementationCommit = "6e20c9547db8beac60cf0a684717705d0c4fbe36";
const acceptanceTestCommit = "923358a39ea373512b5b32f8715af303ae19059c";
const evidenceCommit = "62f892a947969d07a034be281035e9dca9c73292";
const releaseMode = process.argv.slice(2).includes("--release");
const allowedArguments = new Set(["--release"]);

for (const argument of process.argv.slice(2)) {
  if (!allowedArguments.has(argument)) {
    throw new Error(`未知参数：${argument}`);
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fileSha256(path) {
  return sha256(await readFile(path));
}

function safeRelativePath(path) {
  return typeof path === "string"
    && path.length > 0
    && !path.startsWith("/")
    && !path.split("/").includes("..")
    && !path.includes("\\");
}

function git(arguments_) {
  return spawnSync("git", arguments_, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

async function collectEvidenceFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolutePath = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectEvidenceFiles(absolutePath, relativePath));
    } else if (entry.isFile()) {
      files.push(relativePath);
    } else {
      throw new Error(`SW-11 证据目录含不支持的文件类型：${relativePath}`);
    }
  }
  return files;
}

async function verifyEvidenceFiles() {
  const checksumText = await readFile(resolve(evidenceDirectory, "SHA256SUMS"), "utf8");
  const entries = checksumText.trim().split("\n").map((line) => {
    const match = /^([a-f0-9]{64})  \.\/(.+)$/.exec(line);
    if (!match || !safeRelativePath(match[2])) throw new Error("SW-11 证据校验清单格式无效");
    return { expected: match[1], path: match[2] };
  });
  if (entries.length === 0 || new Set(entries.map((entry) => entry.path)).size !== entries.length) {
    throw new Error("SW-11 证据校验清单为空或包含重复路径");
  }
  const expectedPaths = new Set(entries.map((entry) => entry.path));
  const actualPaths = new Set((await collectEvidenceFiles(evidenceDirectory)).filter((path) => path !== "SHA256SUMS"));
  const extraPaths = [...actualPaths].filter((path) => !expectedPaths.has(path)).sort();
  const missingPaths = [...expectedPaths].filter((path) => !actualPaths.has(path)).sort();
  if (extraPaths.length || missingPaths.length) {
    throw new Error(`SW-11 证据文件集合与SHA256SUMS不一致：额外=${extraPaths.join(",") || "无"}；缺失=${missingPaths.join(",") || "无"}`);
  }
  for (const entry of entries) {
    const path = resolve(evidenceDirectory, entry.path);
    if (!path.startsWith(`${evidenceDirectory}/`) || !(await lstat(path)).isFile()) {
      throw new Error(`SW-11 证据文件无效：${entry.path}`);
    }
    if (await fileSha256(path) !== entry.expected) {
      throw new Error(`SW-11 证据文件已漂移：${entry.path}`);
    }
  }
  return entries.length;
}

async function verifySourceFiles() {
  const manifest = JSON.parse(await readFile(resolve(evidenceDirectory, "source-hashes.json"), "utf8"));
  if (manifest.schemaVersion !== "sw11-community-source-hashes-v1" || manifest.algorithm !== "sha256"
    || manifest.implementationCommit !== implementationCommit
    || manifest.acceptanceTestCommit !== acceptanceTestCommit
    || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("SW-11 源码指纹清单格式无效");
  }
  const paths = new Set();
  for (const entry of manifest.files) {
    if (!safeRelativePath(entry?.path) || !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? "") || paths.has(entry.path)) {
      throw new Error("SW-11 源码指纹条目无效或重复");
    }
    paths.add(entry.path);
    const path = resolve(root, entry.path);
    if (!path.startsWith(`${root}/`) || !(await lstat(path)).isFile()) {
      throw new Error(`SW-11 已验收源码不存在：${entry.path}`);
    }
    if (await fileSha256(path) !== entry.sha256) {
      throw new Error(`SW-11 已验收源码已漂移，必须重新执行本地验收：${entry.path}`);
    }
  }
  return paths.size;
}

function verifyGitHistory() {
  const inside = git(["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    throw new Error("SW-11 候选校验必须在包含固定提交历史的 Git 工作区运行");
  }
  for (const commit of [implementationCommit, acceptanceTestCommit, evidenceCommit]) {
    const ancestor = git(["merge-base", "--is-ancestor", commit, "HEAD"]);
    if (ancestor.status !== 0) throw new Error(`当前候选不包含 SW-11 固定提交：${commit}`);
  }
  const headResult = git(["rev-parse", "HEAD"]);
  const head = headResult.stdout.trim();
  if (headResult.status !== 0 || !/^[a-f0-9]{40}$/.test(head)) throw new Error("无法确定候选提交");
  const evidenceDiff = git(["diff", "--quiet", evidenceCommit, "--", evidenceRelativeDirectory]);
  if (evidenceDiff.status !== 0) {
    throw new Error("SW-11 固定证据目录与证据提交不一致；必须重新验收并生成新证据提交");
  }
  const untrackedEvidence = git([
    "ls-files", "--others", "--exclude-standard", "--", evidenceRelativeDirectory
  ]);
  if (untrackedEvidence.status !== 0 || untrackedEvidence.stdout.trim()) {
    throw new Error("SW-11 固定证据目录含未跟踪文件；不得混入发布证据");
  }
  if (releaseMode) {
    const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
    if (status.status !== 0 || status.stdout.trim()) {
      throw new Error("发布模式要求工作区干净；请先提交或移除未跟踪产物");
    }
  }
  return { checked: true, head, evidenceTreeBoundToCommit: true };
}

try {
  const [evidenceFiles, sourceFiles] = await Promise.all([
    verifyEvidenceFiles(),
    verifySourceFiles()
  ]);
  const repository = verifyGitHistory();
  console.log(JSON.stringify({
    schemaVersion: "sw11-candidate-verification-v1",
    passed: true,
    releaseMode,
    implementationCommit,
    acceptanceTestCommit,
    evidenceCommit,
    repository,
    evidenceFiles,
    sourceFiles,
    scope: "local candidate identity and archived evidence integrity; not deployment or onsite acceptance"
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    schemaVersion: "sw11-candidate-verification-v1",
    passed: false,
    releaseMode,
    error: error instanceof Error ? error.message : "SW-11 候选校验失败"
  }, null, 2));
  process.exitCode = 1;
}
