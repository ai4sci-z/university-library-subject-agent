import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const tenderMaterialsRoot = path.join(
  root,
  "docs/投标准备/第五部分响应证明材料_逐项文件夹版_0915"
);

const swDirectoryPattern = /^2\.(\d+)_SW-(\d{2})_(.+)$/u;
const hwDirectoryPattern = /^3\.(\d+)_HW-(\d{2})_(.+)$/u;
const requiredMarkdown = ["00_原条款与材料清单.md", "01_当前实现与补证状态.md"];
const expectedSwIds = Array.from({ length: 25 }, (_, index) => `SW-${String(index + 1).padStart(2, "0")}`);
const expectedHwIds = Array.from({ length: 8 }, (_, index) => `HW-${String(index + 1).padStart(2, "0")}`);

function isSafeRelativeLink(value) {
  return value && !value.startsWith("#") && !/^(?:https?:|mailto:|data:)/iu.test(value);
}

function isExternalTemporaryPath(value) {
  return /(?:^|[\s`"'(<[=：:])(?:\/private\/tmp\/|\/tmp\/|\/Users\/|\/home\/|[A-Za-z]:[\\/]|file:\/\/|\.runtime\/|runtime\/browser-compatibility\/)/u.test(value);
}

function isSafeRepositoryRelativePath(value) {
  if (typeof value !== "string" || !value || path.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value)) return false;
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  return normalized !== ".." && !normalized.startsWith("../");
}

function markdownTargets(file, content) {
  const targets = [];
  for (const match of content.matchAll(/\]\(([^)]+)\)/gu)) {
    const raw = match[1].trim().replace(/^<|>$/gu, "");
    const target = raw.split(/[?#]/u, 1)[0];
    if (isSafeRelativeLink(target)) targets.push(target);
  }
  return targets.map((target) => {
    try {
      return decodeURIComponent(target);
    } catch {
      return target;
    }
  });
}

function checkMarkdownLinks(file, content, failures, warnings = []) {
  for (const target of markdownTargets(file, content)) {
    const resolved = path.resolve(path.dirname(file), target);
    const relative = path.relative(root, resolved);
    if (path.isAbsolute(target)) {
      const externalTarget = target.replace(/:\d+$/u, "");
      const message = `${path.relative(root, file)} -> external_path:${externalTarget}:${fs.existsSync(externalTarget) ? "available" : "missing"}`;
      if (isExternalTemporaryPath(externalTarget)) failures.push(`${message}:external_temporary_path`);
      else warnings.push(message);
    } else if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(resolved)) {
      failures.push(`${path.relative(root, file)} -> ${target}`);
    }
  }
}

function checkTextualPaths(file, content, failures) {
  const pathPattern = /(?<![\/\w])(?:backend|deploy|docs|frontend|qa|scripts)\/[^\s`"'<>\[\](){},，。；、）》)\u4e00-\u9fff]+/gu;
  for (const raw of content.match(pathPattern) ?? []) {
    const target = raw.replace(/[.,;:!?]+$/u, "").replace(/:\d+$/u, "");
    const resolved = path.resolve(root, target);
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(resolved)) {
      failures.push(`${path.relative(root, file)} -> ${target}`);
    }
  }
}

function checkExternalTemporaryPaths(file, content, failures) {
  for (const line of content.split(/\r?\n/u)) {
    if (isExternalTemporaryPath(line)) {
      failures.push(`${path.relative(root, file)}:external_temporary_path:${line.trim().slice(0, 160)}`);
    }
  }
}

function isDocx(file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size < 4) return false;
  const signature = fs.readFileSync(file, { encoding: null, flag: "r" }).subarray(0, 4);
  return signature[0] === 0x50 && signature[1] === 0x4b && signature[2] === 0x03 && signature[3] === 0x04;
}

function docxText(file) {
  if (!isDocx(file)) return "";
  try {
    const xml = execFileSync("unzip", ["-p", file, "word/document.xml"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
    return xml.replace(/<w:tab\s*\/?\s*>/gu, "\t")
      .replace(/<w:br\s*\/?\s*>/gu, "\n")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
  } catch {
    return "";
  }
}

function inspectResponseDocx(file, id) {
  const text = docxText(file);
  if (!text) return { valid: false, missing: [], text: "", date: null };
  try {
    const required = [id, "原始要求", "我们须提交", "当前证明说明", "已整理附件", "缺件"];
    const date = text.match(/更新日期\s*[：:]\s*(20\d{2}-\d{2}-\d{2})/u)?.[1] ?? null;
    return { valid: true, missing: required.filter((phrase) => !text.includes(phrase)), text, date };
  } catch {
    return { valid: false, missing: [], text: "", date: null };
  }
}

function firstUpdateDate(content) {
  return content.match(/更新(?:日期)?\s*[：:]\s*(20\d{2}-\d{2}-\d{2})/u)?.[1] ?? null;
}

function isQualifiedAsHistorical(line) {
  return /不能|不代表|不等于|不得|未|尚|待|缺|仅|不作|不替代|仍未|历史|旧|不是/u.test(line);
}

function auditStrongClaims(file, content, failures) {
  const patterns = [
    /(?:完全|全部|已|已经)?满足(?:采购|招标|验收)(?:要求|条件)?/u,
    /(?:正式|现场|采购人)?验收(?:已|已经)?(?:通过|完成)/u,
    /(?:已|已经)(?:完成|通过)(?:学校|校园)?(?:统一认证)?联调/u,
    /(?:可直接|开箱即用)(?:兼容|对接|部署)/u,
    /(?:全部|所有)运行过程数据(?:均)?(?:已)?(?:完整导出|支持导出)/u
  ];
  for (const line of content.split(/\r?\n|(?<=[。！？；])/u)) {
    if (isQualifiedAsHistorical(line)) continue;
    for (const pattern of patterns) {
      if (pattern.test(line)) {
        failures.push(`${path.relative(root, file)}:unqualified_strong_claim:${line.trim().slice(0, 100)}`);
        break;
      }
    }
  }
}

function collectMarkdownFiles(baseDirectory) {
  const files = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile() && entry.name.endsWith(".md")) files.push(fullPath);
    }
  };
  visit(baseDirectory);
  return files;
}

function collectRegularFiles(baseDirectory) {
  const files = [];
  const visit = (directory, prefix = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix ? path.posix.join(prefix, entry.name) : entry.name;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(fullPath, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  visit(baseDirectory);
  return files;
}

function parseCsvLine(line) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && line[index + 1] === '"' && quoted) { cell += '"'; index += 1; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (char === "," && !quoted) { cells.push(cell); cell = ""; continue; }
    cell += char;
  }
  if (quoted) return null;
  cells.push(cell);
  return cells;
}

export function inspectTenderCatalog(baseDirectory, expectedIds = [...expectedSwIds, ...expectedHwIds]) {
  const failures = [];
  const file = path.join(baseDirectory, "逐项目录.csv");
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { valid: false, rowCount: 0, failures: ["逐项目录.csv:missing"] };
  const lines = fs.readFileSync(file, "utf8").replace(/^\uFEFF/u, "").split(/\r?\n/u).filter(Boolean);
  const header = parseCsvLine(lines.shift() ?? "");
  if (!header || header.length !== 6 || header[0] !== "条款编号" || header[2] !== "文件夹" || header[3] !== "Word文件") {
    failures.push("逐项目录.csv:invalid_header");
  }
  const rows = [];
  for (const [index, line] of lines.entries()) {
    const cells = parseCsvLine(line);
    if (!cells || cells.length !== 6) { failures.push(`逐项目录.csv:line_${index + 2}:invalid_columns`); continue; }
    const [id, , directory, response] = cells;
    rows.push({ id, directory, response });
    if (!expectedIds.includes(id)) failures.push(`逐项目录.csv:unexpected_id:${id}`);
    if (directory && !directory.split(/[\\/]/u).at(-1)?.includes(`_${id}_`)) {
      failures.push(`逐项目录.csv:directory_id_mismatch:${id}:${directory}`);
    }
    const safeDirectory = directory && !path.isAbsolute(directory) && !directory.split(/[\\/]/u).includes("..");
    if (!safeDirectory) failures.push(`逐项目录.csv:unsafe_directory:${directory}`);
    const directoryFile = safeDirectory ? path.join(baseDirectory, directory) : null;
    if (!directoryFile || !fs.existsSync(directoryFile) || !fs.statSync(directoryFile).isDirectory()) {
      failures.push(`逐项目录.csv:missing_directory:${directory}`);
    }
    const safeResponse = response && !path.isAbsolute(response) && !response.split(/[\\/]/u).includes("..");
    const responseFile = safeResponse ? path.join(baseDirectory, response) : null;
    if (response && path.basename(response) !== `${id}_响应证明材料.docx`) {
      failures.push(`逐项目录.csv:response_id_mismatch:${id}:${response}`);
    }
    if (!safeResponse || !responseFile || !fs.existsSync(responseFile) || !fs.statSync(responseFile).isFile()) {
      if (!safeResponse) failures.push(`逐项目录.csv:unsafe_response:${response}`);
      failures.push(`逐项目录.csv:missing_response:${response}`);
    }
  }
  const actualIds = rows.map(row => row.id);
  if (rows.length !== expectedIds.length) failures.push(`逐项目录.csv:expected_${expectedIds.length}_rows_got_${rows.length}`);
  for (const id of expectedIds) if (!actualIds.includes(id)) failures.push(`逐项目录.csv:missing_id:${id}`);
  if (new Set(actualIds).size !== actualIds.length) failures.push("逐项目录.csv:duplicate_id");
  return { valid: failures.length === 0, rowCount: rows.length, failures };
}

export function inspectChecksumManifest(baseDirectory, manifestName = "SHA256SUMS.txt") {
  const failures = [];
  const manifest = path.join(baseDirectory, manifestName);
  if (!fs.existsSync(manifest) || !fs.statSync(manifest).isFile()) {
    return { valid: false, entryCount: 0, failures: [`${manifestName}:missing`] };
  }
  const entries = [];
  const seen = new Set();
  for (const [index, line] of fs.readFileSync(manifest, "utf8").split(/\r?\n/u).entries()) {
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64}) {2}(.+)$/u);
    if (!match) {
      failures.push(`${manifestName}:line_${index + 1}:invalid_format`);
      continue;
    }
    const [, expected, relativePath] = match;
    const normalized = path.posix.normalize(relativePath);
    if (path.isAbsolute(relativePath) || normalized === ".." || normalized.startsWith("../") || normalized !== relativePath) {
      failures.push(`${manifestName}:line_${index + 1}:unsafe_path:${relativePath}`);
      continue;
    }
    if (relativePath === manifestName) failures.push(`${manifestName}:line_${index + 1}:self_reference`);
    if (seen.has(relativePath)) failures.push(`${manifestName}:line_${index + 1}:duplicate_path:${relativePath}`);
    seen.add(relativePath);
    entries.push(relativePath);
    const file = path.join(baseDirectory, ...relativePath.split("/"));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      failures.push(`${manifestName}:missing_file:${relativePath}`);
      continue;
    }
    const actual = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (actual !== expected) failures.push(`${manifestName}:hash_mismatch:${relativePath}`);
  }
  const actualFiles = collectRegularFiles(baseDirectory).filter(relativePath => relativePath !== manifestName);
  for (const relativePath of actualFiles) {
    if (!seen.has(relativePath)) failures.push(`${manifestName}:unlisted_file:${relativePath}`);
  }
  for (const relativePath of entries) {
    if (!actualFiles.includes(relativePath)) failures.push(`${manifestName}:non_regular_entry:${relativePath}`);
  }
  return { valid: failures.length === 0, entryCount: entries.length, fileCount: actualFiles.length, failures };
}

function isProjectInventory(baseDirectory) {
  return path.resolve(baseDirectory) === path.resolve(tenderMaterialsRoot);
}

function gitHead(repositoryRoot = root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export function parseGitStatus(statusOutput) {
  return String(statusOutput ?? "").split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean);
}

export function inspectWorkingTree(repositoryRoot = root, statusOutput) {
  let output = statusOutput;
  if (output === undefined) {
    try {
      output = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
        cwd: repositoryRoot,
        encoding: "utf8"
      });
    } catch {
      output = "git_status_unavailable";
    }
  }
  const entries = parseGitStatus(output);
  return { clean: entries.length === 0, entries };
}

export function inspectBrowserEvidence(repositoryRoot = root) {
  const evidenceRoot = path.join(repositoryRoot, "qa/evidence");
  const candidates = fs.existsSync(evidenceRoot)
    ? fs.readdirSync(evidenceRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^browser-compatibility-\d{8}$/u.test(entry.name))
      .map(entry => entry.name)
      .sort()
    : [];
  if (candidates.length === 0) return { status: "missing", warnings: ["browser_compatibility_evidence_missing"], failures: [] };

  const directory = candidates.at(-1);
  const folder = path.join(evidenceRoot, directory);
  const warnings = [];
  const failures = [];
  const suffixDate = directory.match(/(\d{8})$/u)?.[1] ?? null;
  const readJson = file => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  };
  const summary = readJson(path.join(folder, "summary.json"));
  const inventory = readJson(path.join(folder, "inventory.json"));
  const sourceHashes = readJson(path.join(folder, "source-sha256.json"));
  if (!summary || !inventory || !sourceHashes) {
    failures.push(`${path.relative(root, folder)}:evidence_metadata_missing`);
    return { status: "invalid", directory, suffixDate, warnings, failures };
  }
  if (!summary.baseline || !/^[0-9a-f]{7,64}$/u.test(summary.baseline)) failures.push(`${path.relative(root, folder)}:evidence_baseline_missing`);
  if (!Array.isArray(sourceHashes.files)) failures.push(`${path.relative(root, folder)}:source_hash_manifest_invalid`);

  const inventoryDate = (() => {
    if (!inventory.capturedAt) return null;
    const parsed = new Date(inventory.capturedAt);
    if (Number.isNaN(parsed.getTime())) return null;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(parsed);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.year}${values.month}${values.day}`;
  })();
  if (suffixDate && inventoryDate && suffixDate !== inventoryDate) {
    failures.push(`${path.relative(root, folder)}:evidence_date_mismatch:${suffixDate}:${inventoryDate}`);
  }
  if (!inventoryDate) failures.push(`${path.relative(root, folder)}:evidence_capture_date_missing`);
  const chrome = inventory.browsers?.find(browser => browser.id === "chrome");
  const chromeMajor = chrome?.version?.match(/^(\d+)/u)?.[1] ?? null;
  if (!chrome || chrome.status !== "available" || !chromeMajor) {
    warnings.push(`${path.relative(root, folder)}:formal_chrome_version_unavailable`);
  }

  const drift = [];
  const currentHead = gitHead(repositoryRoot);
  if (currentHead && summary.baseline && currentHead !== summary.baseline) {
    drift.push({ kind: "git-head", expected: summary.baseline, actual: currentHead });
  }
  for (const entry of Array.isArray(sourceHashes.files) ? sourceHashes.files : []) {
    if (!isSafeRepositoryRelativePath(entry.path)) {
      drift.push({ kind: "unsafe-source-path", path: entry.path ?? null });
      continue;
    }
    const file = path.join(repositoryRoot, entry.path);
    if (!fs.existsSync(file)) {
      drift.push({ kind: "missing-source", path: entry.path });
      continue;
    }
    const actual = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (actual !== entry.sha256) drift.push({ kind: "source-hash", path: entry.path });
  }
  const workingTree = inspectWorkingTree(repositoryRoot);
  if (drift.length) failures.push({ code: "browser_evidence_candidate_drift", drift });
  if (!workingTree.clean) failures.push({ code: "browser_evidence_worktree_dirty", entries: workingTree.entries });
  return {
    status: failures.length ? "invalid" : "available",
    directory,
    path: path.relative(root, folder),
    suffixDate,
    inventoryDate,
    chromeMajor,
    chromeVersion: chrome?.version ?? null,
    baseline: summary.baseline ?? null,
    currentHead,
    driftCount: drift.length,
    workingTreeClean: workingTree.clean,
    workingTreeEntries: workingTree.entries,
    warnings,
    failures
  };
}

function inspectHardwareMaterials(baseDirectory, failures) {
  const entries = fs.readdirSync(baseDirectory, { withFileTypes: true });
  const rows = [];
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  for (const directory of directories) {
    const match = directory.match(hwDirectoryPattern);
    if (!match) continue;
    const [, sectionNumber, idNumber, title] = match;
    const id = `HW-${idNumber}`;
    const folder = path.join(baseDirectory, directory);
    const original = path.join(folder, "00_原条款与材料清单.md");
    const response = path.join(folder, `${id}_响应证明材料.docx`);
    if (Number(sectionNumber) !== Number(idNumber)) failures.push(`${directory}:section_number_mismatch`);
    if (!fs.existsSync(original)) failures.push(`${directory}:00_原条款与材料清单.md_missing`);
    const check = inspectResponseDocx(response, id);
    if (!check.valid) failures.push(`${directory}:${id}_响应证明材料.docx_invalid`);
    for (const phrase of ["原始要求", "我们须提交", "当前证明说明"]) {
      if (!check.text.includes(phrase)) failures.push(`${directory}:${id}_响应证明材料.docx_missing_${phrase}`);
    }
    rows.push({ id, directory, title, original: fs.existsSync(original), responseDocx: check.valid });
  }
  const actualIds = rows.map(row => row.id);
  if (rows.length !== expectedHwIds.length) failures.push(`expected_8_hw_folders_got_${rows.length}`);
  for (const id of expectedHwIds) if (!actualIds.includes(id)) failures.push(`missing_${id}`);
  for (const id of actualIds) if (!expectedHwIds.includes(id)) failures.push(`unexpected_${id}`);
  if (new Set(actualIds).size !== actualIds.length) failures.push("duplicate_hw_id");
  return rows;
}

export function collectTenderMaterialInventory(baseDirectory = tenderMaterialsRoot) {
  if (!fs.existsSync(baseDirectory)) throw new Error("tender_materials_root_missing");
  const entries = fs.readdirSync(baseDirectory, { withFileTypes: true });
  const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const rows = [];
  const failures = [];
  const auditWarnings = [];

  for (const directory of directories) {
    const match = directory.match(swDirectoryPattern);
    if (!match) continue;
    const [, sectionNumber, idNumber, title] = match;
    const id = `SW-${idNumber}`;
    const folder = path.join(baseDirectory, directory);
    const original = path.join(folder, requiredMarkdown[0]);
    const status = path.join(folder, requiredMarkdown[1]);
    const responseName = `${id}_响应证明材料.docx`;
    const response = path.join(folder, responseName);

    if (Number(sectionNumber) !== Number(idNumber)) failures.push(`${directory}:section_number_mismatch`);
    for (const required of [original, status]) {
      if (!fs.existsSync(required) || !fs.statSync(required).isFile()) failures.push(`${directory}:${path.basename(required)}_missing`);
    }
    const responseCheck = inspectResponseDocx(response, id);
    if (!responseCheck.valid) failures.push(`${directory}:${responseName}_invalid`);
    for (const phrase of responseCheck.missing) {
      failures.push(`${directory}:${responseName}_missing_${phrase}`);
    }

    const originalText = fs.existsSync(original) ? fs.readFileSync(original, "utf8") : "";
    const statusText = fs.existsSync(status) ? fs.readFileSync(status, "utf8") : "";
    for (const phrase of ["采购要求", "响应证明材料", "核验/验收方式"]) {
      if (!originalText.includes(phrase)) failures.push(`${directory}:original_missing_${phrase}`);
    }
    if (!new RegExp(`\\b${id}\\b`, "u").test(statusText)) failures.push(`${directory}:status_missing_${id}`);
    checkMarkdownLinks(original, originalText, failures, auditWarnings);
    checkMarkdownLinks(status, statusText, failures, auditWarnings);
    const statusDate = firstUpdateDate(statusText);
    if (responseCheck.date && statusDate && responseCheck.date < statusDate) {
      failures.push(`${directory}:${responseName}_older_than_status:${responseCheck.date}:${statusDate}`);
    }
    checkTextualPaths(status, statusText, failures);
    checkExternalTemporaryPaths(status, statusText, failures);
    checkTextualPaths(response, responseCheck.text, failures);
    checkExternalTemporaryPaths(response, responseCheck.text, failures);
    auditStrongClaims(status, statusText, failures);
    auditStrongClaims(response, responseCheck.text, failures);

    rows.push({ id, directory, title, original: fs.existsSync(original), status: fs.existsSync(status), responseDocx: responseCheck.valid && responseCheck.missing.length === 0 });
  }

  for (const file of collectMarkdownFiles(baseDirectory)) {
    const content = fs.readFileSync(file, "utf8");
    checkMarkdownLinks(file, content, failures, auditWarnings);
    checkTextualPaths(file, content, failures);
    checkExternalTemporaryPaths(file, content, failures);
  }

  const expectedIds = expectedSwIds;
  const actualIds = rows.map((row) => row.id);
  if (rows.length !== expectedIds.length) failures.push(`expected_25_sw_folders_got_${rows.length}`);
  for (const id of expectedIds) if (!actualIds.includes(id)) failures.push(`missing_${id}`);
  for (const id of actualIds) if (!expectedIds.includes(id)) failures.push(`unexpected_${id}`);
  if (new Set(actualIds).size !== actualIds.length) failures.push("duplicate_sw_id");

  const evidenceAudit = isProjectInventory(baseDirectory)
    ? inspectBrowserEvidence(root)
    : { status: "not-run", warnings: [], failures: [] };
  const hardwareFailures = [];
  const hardware = isProjectInventory(baseDirectory) ? inspectHardwareMaterials(baseDirectory, hardwareFailures) : [];
  failures.push(...(evidenceAudit.failures ?? []), ...hardwareFailures);
  const checksumAudits = isProjectInventory(baseDirectory) ? [
    inspectChecksumManifest(baseDirectory),
    inspectChecksumManifest(path.join(baseDirectory, "00_总说明与确认文件/响应证明材料"), "SHA256SUMS.txt")
  ] : [];
  failures.push(...checksumAudits.flatMap(audit => audit.failures));
  const catalogAudit = isProjectInventory(baseDirectory)
    ? inspectTenderCatalog(baseDirectory)
    : { valid: true, rowCount: null, failures: [] };
  failures.push(...catalogAudit.failures);

  if (evidenceAudit.chromeMajor) {
    const currentChromeClaim = /Chrome\s+(?:为\s+)?(\d+)(?:\.\d+)?/gu;
    for (const row of rows) {
      const folder = path.join(baseDirectory, row.directory);
      for (const file of [path.join(folder, requiredMarkdown[1]), path.join(folder, `${row.id}_响应证明材料.docx`)]) {
        const text = file.endsWith(".docx") ? docxText(file) : fs.readFileSync(file, "utf8");
        for (const match of text.matchAll(currentChromeClaim)) {
          const before = text.slice(0, match.index);
          const start = Math.max(before.lastIndexOf("。"), before.lastIndexOf("！"), before.lastIndexOf("？"), before.lastIndexOf("；")) + 1;
          const after = text.slice(match.index);
          const endCandidates = [after.indexOf("。"), after.indexOf("！"), after.indexOf("？"), after.indexOf("；")].filter(value => value >= 0);
          const end = endCandidates.length ? match.index + Math.min(...endCandidates) : text.length;
          const context = text.slice(start, end);
          if (/(?:正式|最新)/u.test(context) && !/历史|旧|此前/u.test(context)
            && match[1] !== evidenceAudit.chromeMajor) {
            failures.push(`${path.relative(root, file)}:browser_version_claim_drift:Chrome_${match[1]}_vs_${evidenceAudit.chromeMajor}`);
          }
        }
      }
    }
  }

  return {
    schemaVersion: "subject-agent.tender-materials.v1",
    root: path.relative(root, baseDirectory),
    expectedCount: expectedIds.length,
    actualCount: rows.length,
    rows,
    hardware,
    checksumAudits,
    catalogAudit,
    evidenceAudit,
    warnings: [...auditWarnings, ...(evidenceAudit.warnings ?? [])],
    failures: [...new Set(failures)],
    passed: failures.length === 0
  };
}

export function main() {
  const exportMarker = path.join(root, ".source-export.json");
  if (!fs.existsSync(tenderMaterialsRoot) && fs.existsSync(exportMarker)) {
    const policy = JSON.parse(fs.readFileSync(exportMarker, "utf8"));
    if (policy.schemaVersion === 1 && policy.privateDocumentsExcluded === true) {
      process.stdout.write(`${JSON.stringify({
        status: "skipped",
        scope: "private-tender-materials-only",
        reason: "Private procurement documents are excluded from this source snapshot; application checks are unchanged."
      }, null, 2)}\n`);
      return;
    }
  }
  const result = collectTenderMaterialInventory();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
