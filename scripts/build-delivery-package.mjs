import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applySecretAllowlist, loadSecretAllowlist, scanText } from "./secret-scan-lib.mjs";
import {
  assertRecipientSurface,
  isRecipientSourcePath,
  normalizeRecipientConfiguration,
  relocateRecipientFiles,
  writeRecipientDocuments
} from "./delivery-package-content.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..");
const RELEASE_DIR = path.join(ROOT, "release");
const PACKAGE_VERSION = 3;
const PRODUCT_NAME = "高校图书馆学科智能体平台";
const TEXT_EXTENSIONS = new Set([
  "", ".cjs", ".conf", ".css", ".csv", ".html", ".js", ".json", ".jsx", ".map",
  ".md", ".mjs", ".py", ".pyi", ".sh", ".sql", ".svg", ".toml", ".ts", ".tsx",
  ".txt", ".xml", ".yaml", ".yml"
]);

function fail(message) {
  throw new Error(`交付包构建失败：${message}`);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: options.cwd ?? ROOT,
    encoding: options.binary ? null : "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1", ...options.env },
    maxBuffer: 128 * 1024 * 1024,
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"]
  });
}

function commandExists(command) {
  try {
    execFileSync("/bin/sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function parseCommit() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--commit" || !/^[a-f0-9]{40}$/i.test(args[1])) {
    fail("必须显式传入完整 40 位提交号，例如 npm run delivery:build -- --commit \"$(git rev-parse HEAD)\"");
  }
  const resolved = run("git", ["rev-parse", "--verify", `${args[1]}^{commit}`]).trim();
  if (resolved.toLowerCase() !== args[1].toLowerCase()) fail("提交号不能解析为同一个 Git commit");
  return resolved;
}

function assertCleanWorktree() {
  const status = run("git", ["status", "--porcelain=v1", "--untracked-files=all"]).trim();
  if (status) fail("Git 工作区不干净；请先提交或处理未跟踪文件，再从固定提交构建");
}

function normalize(relativePath) {
  return relativePath.split(path.sep).join("/").replace(/^\.\//, "");
}

function walkFiles(root) {
  const files = [];
  const visit = (directory, relativeDirectory = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relativePath = normalize(path.join(relativeDirectory, entry.name));
      const absolutePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) fail(`归档中不允许符号链接：${relativePath}`);
      if (entry.isDirectory()) visit(absolutePath, relativePath);
      else if (entry.isFile()) files.push(relativePath);
      else fail(`归档中出现不支持的文件类型：${relativePath}`);
    }
  };
  visit(root);
  return files.sort((left, right) => left.localeCompare(right, "en"));
}

function isForbiddenPath(relativePath) {
  const normalized = normalize(relativePath);
  const parts = normalized.split("/");
  const basename = parts.at(-1) ?? "";
  const forbiddenDirectory = parts.some((part) => new Set([
    ".git", ".runtime", ".auth", "node_modules", "dist", "playwright-report", "test-results",
    ".release-state", "backups", "coverage", "release"
  ]).has(part));
  if (forbiddenDirectory) return true;
  if (/^\.env(?:\..+)?$/.test(basename) && !basename.endsWith(".example")) return true;
  if (/\.(?:sqlite|sqlite3|db|log|storageState\.json)$/i.test(basename)) return true;
  return false;
}

const isDeliverySourcePath = isRecipientSourcePath;

function removeEmptyDirectories(root) {
  const directories = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        const absolute = path.join(directory, entry.name);
        visit(absolute);
        directories.push(absolute);
      }
    }
  };
  visit(root);
  directories.sort((left, right) => right.length - left.length);
  for (const directory of directories) {
    if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
  }
}

function pruneSourceTree(sourceRoot) {
  const excluded = [];
  for (const relativePath of walkFiles(sourceRoot)) {
    if (!isDeliverySourcePath(relativePath)) {
      fs.rmSync(path.join(sourceRoot, relativePath), { force: true });
      excluded.push(relativePath);
    }
  }
  removeEmptyDirectories(sourceRoot);
  return excluded.sort((left, right) => left.localeCompare(right, "en"));
}

function sha256(absolutePath) {
  return createHash("sha256").update(fs.readFileSync(absolutePath)).digest("hex");
}

function scanPackage(packageRoot) {
  const findings = [];
  const allowlist = loadSecretAllowlist(ROOT);
  for (const relativePath of walkFiles(packageRoot)) {
    if (isForbiddenPath(relativePath)) fail(`发现禁止进入交付包的路径：${relativePath}`);
    const absolutePath = path.join(packageRoot, relativePath);
    const metadata = fs.statSync(absolutePath);
    const basename = path.posix.basename(relativePath);
    const isText = basename === "Dockerfile" || basename.endsWith(".Dockerfile")
      || TEXT_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase());
    if (!isText || metadata.size > 5 * 1024 * 1024) continue;
    const content = fs.readFileSync(absolutePath);
    // Tracked design references include PDF/DOCX and historical .DS_Store files. A NUL byte
    // proves the candidate is binary; the repository scanner has already audited its path.
    if (content.includes(0)) continue;
    const packageFindings = scanText(relativePath, content.toString("utf8"));
    const allowlistFindings = packageFindings.map((finding) => ({ ...finding }));
    const remaining = applySecretAllowlist(allowlistFindings, allowlist);
    findings.push(...packageFindings.filter((_, index) => remaining.includes(allowlistFindings[index])));
  }
  if (findings.length) {
    const summary = findings.map((item) => `${item.path} [${item.rule}:${item.fingerprint}]`).join(", ");
    fail(`归档文本密钥扫描未通过（仅显示路径、规则和指纹）：${summary}`);
  }
}

function writeInternalChecksums(packageRoot) {
  const checksumPath = path.join(packageRoot, "SHA256SUMS");
  const lines = walkFiles(packageRoot)
    .filter((relativePath) => relativePath !== "SHA256SUMS")
    .map((relativePath) => `${sha256(path.join(packageRoot, relativePath))}  ${relativePath}`);
  fs.writeFileSync(checksumPath, `${lines.join("\n")}\n`, "utf8");
}

function verifyInternalChecksums(packageRoot) {
  const checksumPath = path.join(packageRoot, "SHA256SUMS");
  const lines = fs.readFileSync(checksumPath, "utf8").trim().split("\n").filter(Boolean);
  const expectedPaths = [];
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64})  (.+)$/);
    if (!match) fail(`SHA256SUMS 格式无效：${line}`);
    const [, expected, relativePath] = match;
    if (relativePath.includes("../") || path.isAbsolute(relativePath)) fail("SHA256SUMS 含越界路径");
    const absolutePath = path.join(packageRoot, relativePath);
    if (!fs.existsSync(absolutePath) || sha256(absolutePath) !== expected) {
      fail(`内部校验和不匹配：${relativePath}`);
    }
    expectedPaths.push(relativePath);
  }
  const actualPaths = walkFiles(packageRoot).filter((relativePath) => relativePath !== "SHA256SUMS");
  if (JSON.stringify(expectedPaths.sort()) !== JSON.stringify(actualPaths.sort())) {
    fail("SHA256SUMS 未完整覆盖交付包文件");
  }
}

function normalizeMetadata(root, timestamp) {
  const visit = (absolutePath) => {
    const metadata = fs.lstatSync(absolutePath);
    if (metadata.isDirectory()) {
      for (const name of fs.readdirSync(absolutePath)) visit(path.join(absolutePath, name));
      fs.chmodSync(absolutePath, 0o755);
    } else if (metadata.isFile() && !(metadata.mode & 0o111)) {
      fs.chmodSync(absolutePath, 0o644);
    }
    fs.utimesSync(absolutePath, timestamp, timestamp);
  };
  visit(root);
}

function main() {
  const commit = parseCommit();
  assertCleanWorktree();
  run(process.execPath, [path.join(ROOT, "scripts/scan-secrets.mjs")], { stdio: "inherit" });

  const shortCommit = commit.slice(0, 12);
  const packageName = `university-library-subject-agent-delivery-${shortCommit}`;
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subject-agent-delivery-"));
  const stagingRoot = path.join(temporaryRoot, "staging");
  const packageRoot = path.join(stagingRoot, packageName);
  const sourceRoot = packageRoot;
  fs.mkdirSync(sourceRoot, { recursive: true });

  try {
    const trackedPaths = run("git", ["ls-tree", "-r", "-z", "--name-only", commit])
      .split("\0").filter(Boolean);
    const includedTrackedPaths = trackedPaths.filter(isDeliverySourcePath);
    const excludedTrackedPaths = trackedPaths
      .filter((item) => !isDeliverySourcePath(item))
      .sort((left, right) => left.localeCompare(right, "en"));
    const sourceTar = path.join(temporaryRoot, "source.tar");
    run("git", ["archive", "--format=tar", `--output=${sourceTar}`, commit]);
    run("tar", ["-xf", sourceTar, "-C", sourceRoot]);
    const excludedPaths = pruneSourceTree(sourceRoot);
    if (excludedPaths.length !== excludedTrackedPaths.length
      || excludedPaths.some((item, index) => item !== excludedTrackedPaths[index])) {
      fail("源码裁剪结果与固定提交文件清单不一致");
    }

    const migrationCount = includedTrackedPaths.filter((item) => /^backend\/drizzle\/\d{4}_.+\.sql$/.test(item)).length;
    const buildTimestamp = run("git", ["show", "-s", "--format=%cI", commit]).trim();
    const commitEpoch = Number(run("git", ["show", "-s", "--format=%ct", commit]).trim());
    relocateRecipientFiles(packageRoot);
    const endpointTransformations = normalizeRecipientConfiguration(packageRoot);
    writeRecipientDocuments(packageRoot, { shortCommit, migrationCount });
    assertRecipientSurface(packageRoot);
    const expectedContentFileCount = walkFiles(packageRoot).length + 1;
    const manifest = {
      packageFormat: "subject-agent-delivery",
      packageFormatVersion: PACKAGE_VERSION,
      productName: PRODUCT_NAME,
      sourceCommit: commit,
      sourceCommitShort: shortCommit,
      buildTimestamp,
      timestampPolicy: "Git commit timestamp; identical commit produces stable package metadata",
      publicUrl: null,
      publicUrlPolicy: "No temporary server address is distributed in the delivery package; the client supplies its own formal URL after deployment.",
      migrationCount,
      trackedFileCount: includedTrackedPaths.length,
      originalTrackedFileCount: trackedPaths.length,
      excludedTrackedFileCount: excludedTrackedPaths.length,
      sourceSelection: {
        policyVersion: 2,
        retained: [
          "项目根目录、前端、后端、数据库迁移、部署配置、环境模板、测试和运行脚本",
          "接收方安装、配置、开发、集成、验收、运维和回滚文档",
          "经整理的 API、字段、导出格式和技术参考文件"
        ],
        omitted: [
          "开发过程工具、临时过程记录、运行产物和验收工作底稿",
          "投标材料包及重复压缩包",
          "依赖目录、构建产物、数据库运行卷、环境文件、登录态、日志和备份"
        ]
      },
      recipientTransformations: {
        policy: "Public model IDs, runtime paths and dependencies are preserved. Developer endpoint defaults and matching test fixtures use non-routable placeholders; internal work-item labels are normalized for the recipient without changing behavior.",
        contentReplacements: endpointTransformations,
        checks: "Root and frontend checks use scripts/recipient-check.mjs; checks requiring omitted internal documents are excluded. Recipients may initialize their own Git repository.",
        documentation: "Recipient installation, operation, integration and acceptance documents replace development records. Markdown terminology and reference links are normalized."
      },
      contentFileCountExcludingChecksums: expectedContentFileCount,
      sourceDirectory: ".",
      entryDocuments: [
        "README.md",
        "交付清单.md",
        "docs/delivery/README.md",
        "docs/delivery/installation.md",
        "docs/delivery/configuration.md",
        "docs/delivery/deployment.md",
        "docs/delivery/development.md",
        "docs/delivery/integration.md",
        "docs/delivery/acceptance.md",
        "docs/delivery/test-summary.md",
        "docs/delivery/operations.md",
        "docs/technical/README.md",
        "docs/technical/architecture.md",
        "docs/technical/database.md",
        "docs/technical/configuration-reference.md",
        "docs/technical/integration-reference.md",
        "docs/technical/api-catalog.csv"
      ],
      exclusions: "Secrets, private environment files, local databases, dependency directories, builds, runtime state, private evidence, internal process records, logs, authentication state and backups are never delivery inputs."
    };
    fs.writeFileSync(path.join(packageRoot, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    if (walkFiles(packageRoot).length !== expectedContentFileCount) {
      fail("Manifest 文件计数与固定提交内容不一致");
    }

    scanPackage(packageRoot);
    writeInternalChecksums(packageRoot);
    verifyInternalChecksums(packageRoot);
    normalizeMetadata(packageRoot, new Date(commitEpoch * 1000));

    fs.mkdirSync(RELEASE_DIR, { recursive: true });
    const tarPath = path.join(RELEASE_DIR, `${packageName}.tar`);
    const tarGzPath = `${tarPath}.gz`;
    const zipPath = path.join(RELEASE_DIR, `${packageName}.zip`);
    const unpackedPath = path.join(RELEASE_DIR, packageName);
    const artifactChecksumPath = path.join(RELEASE_DIR, `${packageName}.artifacts.sha256`);
    for (const outputPath of [tarPath, tarGzPath, zipPath, unpackedPath, artifactChecksumPath]) {
      fs.rmSync(outputPath, { recursive: true, force: true });
    }

    const archivePathLength = Math.max(
      packageName.length,
      ...walkFiles(packageRoot).map((relativePath) => Buffer.byteLength(`${packageName}/${relativePath}`, "utf8"))
    );
    // macOS pax rejects long complete member names even though the filesystem accepts them.
    // Use bsdtar for the deep tender-evidence tree; normalized mtimes and fixed ownership keep
    // the fallback archive deterministic while preserving every path.
    if (commandExists("pax") && archivePathLength <= 240) {
      // macOS bsdtar records filesystem atime/ctime and xattrs in PAX headers. pax does not,
      // so it keeps repeated builds of the same normalized staging tree byte-identical.
      execFileSync("pax", ["-w", "-x", "pax", "-f", tarPath, packageName], {
        cwd: stagingRoot,
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        stdio: ["ignore", "pipe", "pipe"]
      });
    } else {
      // bsdtar handles long member names; GNU tar remains compatible with the same flags.
      run("tar", ["-cf", tarPath, "--format", "pax", "--uid", "0", "--gid", "0",
        "--uname", "root", "--gname", "root", "-C", stagingRoot, packageName]);
    }
    run("gzip", ["-n", "-f", tarPath]);
    const zipInputs = walkFiles(packageRoot).map((relativePath) => `${packageName}/${relativePath}`).join("\n");
    execFileSync("zip", ["-X", "-q", zipPath, "-@"], {
      cwd: stagingRoot,
      input: `${zipInputs}\n`,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      maxBuffer: 128 * 1024 * 1024
    });
    fs.cpSync(packageRoot, unpackedPath, { recursive: true, preserveTimestamps: true });

    const verificationRoot = path.join(temporaryRoot, "verify");
    fs.mkdirSync(verificationRoot);
    run("tar", ["-xzf", tarGzPath, "-C", verificationRoot]);
    const extractedRoot = path.join(verificationRoot, packageName);
    scanPackage(extractedRoot);
    verifyInternalChecksums(extractedRoot);
    run("unzip", ["-tq", zipPath]);
    const zipVerificationRoot = path.join(temporaryRoot, "verify-zip");
    fs.mkdirSync(zipVerificationRoot);
    run("unzip", ["-q", zipPath, "-d", zipVerificationRoot]);
    const zipExtractedRoot = path.join(zipVerificationRoot, packageName);
    scanPackage(zipExtractedRoot);
    verifyInternalChecksums(zipExtractedRoot);

    const artifactLines = [tarGzPath, zipPath]
      .map((artifactPath) => `${sha256(artifactPath)}  ${path.basename(artifactPath)}`);
    fs.writeFileSync(artifactChecksumPath, `${artifactLines.join("\n")}\n`, "utf8");
    console.log(JSON.stringify({
      packageName,
      sourceCommit: commit,
      unpackedPath,
      archives: artifactLines,
      artifactChecksumPath,
      verified: true
    }, null, 2));
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
