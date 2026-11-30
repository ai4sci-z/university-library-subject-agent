import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applySecretAllowlist, loadSecretAllowlist, scanText } from "./secret-scan-lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseDirectory = path.join(root, "release");
const materialsPath = "docs/投标准备/第五部分响应证明材料_逐项文件夹版_0915";
const formalMaterialsPath = "docs/投标准备/正式投标材料";
const supportFiles = [
  ["docs/投标准备/响应证明材料/technical/api-catalog.csv", "support/technical/api-catalog.csv"],
  ["docs/投标准备/响应证明材料/technical/schema-fields.csv", "support/technical/schema-fields.csv"],
  ["docs/投标准备/响应证明材料/technical/导出格式与范围.csv", "support/technical/导出格式与范围.csv"],
  ["docs/投标准备/响应证明材料/technical/角色权限矩阵.csv", "support/technical/角色权限矩阵.csv"],
  ["docs/投标准备/响应证明材料/technical/统计指标口径.csv", "support/technical/统计指标口径.csv"],
  ["docs/投标准备/响应证明材料/technical/dependency-licenses.csv", "support/technical/dependency-licenses.csv"]
];
const textExtensions = new Set(["", ".csv", ".json", ".md", ".mjs", ".py", ".sh", ".txt", ".ts", ".tsx", ".xml", ".yaml", ".yml"]);
const swPattern = /^2\.(\d+)_SW-(\d{2})_/u;
const hwPattern = /^3\.(\d+)_HW-(\d{2})_/u;
const expectedSw = Array.from({ length: 25 }, (_, index) => `SW-${String(index + 1).padStart(2, "0")}`);
const expectedHw = Array.from({ length: 8 }, (_, index) => `HW-${String(index + 1).padStart(2, "0")}`);

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: options.binary ? null : "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    maxBuffer: 128 * 1024 * 1024,
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"]
  });
}

function fail(message) {
  throw new Error(`投标材料包构建失败：${message}`);
}

function parseCommit() {
  const args = process.argv.slice(2);
  if (![2, 4].includes(args.length) || args[0] !== "--commit" || !/^[a-f0-9]{40}$/iu.test(args[1]) ||
      (args.length === 4 && (args[2] !== "--browser-evidence" || !args[3]))) {
    fail("必须显式传入完整40位提交号，例如 npm run tender:build -- --commit \"$(git rev-parse HEAD)\"");
  }
  const resolved = run("git", ["rev-parse", "--verify", `${args[1]}^{commit}`]).trim();
  if (resolved.toLowerCase() !== args[1].toLowerCase()) fail("提交号不能解析为同一个Git commit");
  return { commit: resolved, browserEvidence: args[3] ? path.resolve(root, args[3]) : null };
}

function copyBrowserEvidence(source, packageRoot, commit) {
  if (!source) return null;
  const summaryPath = path.join(source, "summary.json");
  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  if (summary.exitCode !== 0 || !summary.passedAvailable || summary.report?.status !== "passed" ||
      !/^[a-f0-9]{40}$/u.test(summary.baseline) || summary.sourceDrift?.length) {
    fail("浏览器记录不是成功且无源码漂移的基线");
  }
  const drift = run("git", ["diff", "--name-only", summary.baseline, commit, "--", "backend/src", "frontend/src", "backend/package-lock.json", "frontend/package-lock.json"]);
  if (drift.trim()) fail("浏览器记录之后业务源码已变动；应选择匹配的记录");
  const destination = path.join(packageRoot, "support/browser-compatibility");
  fs.mkdirSync(path.join(destination, "artifacts"), { recursive: true });
  const sourceFiles = JSON.parse(fs.readFileSync(path.join(source, "artifact-sha256.json"), "utf8")).files;
  const artifacts = [];
  for (const record of sourceFiles) {
    const relative = normalize(record.path);
    if (relative.includes("/attachments/") || !/\.(png|csv|json)$/u.test(relative)) continue;
    const original = path.resolve(source, relative);
    if (!original.startsWith(`${source}${path.sep}`) || sha256(original) !== record.sha256) fail("浏览器附件路径或校验值不匹配");
    const target = `artifacts/${path.basename(relative)}`;
    if (artifacts.some(item => item.path === target)) fail(`浏览器附件名称重复：${target}`);
    fs.copyFileSync(original, path.join(destination, target));
    artifacts.push({ path: target, sha256: record.sha256, bytes: fs.statSync(original).size });
  }
  const report = {
    testedSourceCommit: summary.baseline,
    packagedSourceCommit: commit,
    finishedAt: summary.finishedAt,
    status: summary.report.status,
    frontendMode: summary.frontendMode,
    tests: summary.report.tests,
    procurementTwoMajorVersionsVerified: summary.procurementTwoMajorVersionsVerified,
    officialSafariVerified: false,
    sourceSummarySha256: sha256(summaryPath),
    artifacts,
  };
  fs.writeFileSync(path.join(destination, "summary.json"), `${JSON.stringify(report, null, 2)}\n`);
  const rows = summary.report.tests.map(item => `| ${item.project} | ${item.scenario.version} | ${item.scenario.width} | ${item.status} |`).join("\n");
  fs.writeFileSync(path.join(destination, "README.md"), `# 浏览器功能测试记录

测试完成时间：${summary.finishedAt}。源码基线：${summary.baseline}。
本包版本相对于该基线，业务源码及依赖锁定文件无变化；交付编排不作为重新测试记录。

| 浏览器或内核 | 实际版本 | 窗口宽度 | 结果 |
| --- | --- | --- | --- |
${rows}

流程覆盖用户/管理员登录、筛选、排序分页、CSV/JSON下载、标注保存、审计及退出后旧会话拒绝。使用合成测试数据及本地MySQL，页面错误与外部调用均为0。附件包含实际截图和导出文件，校验值在summary.json中。

WebKit记录不代表正式Safari实测。每种浏览器测试一个版本，两个窗口宽度不代表两个主要版本；未覆盖的浏览器版本在约定验收环境确认。
`);
  return { testedSourceCommit: summary.baseline, finishedAt: summary.finishedAt, sourceSummarySha256: report.sourceSummarySha256, artifactCount: artifacts.length };
}

function assertCleanWorktree() {
  const status = run("git", ["status", "--porcelain=v1", "--untracked-files=all"]).trim();
  if (status) fail("Git工作区不干净；请先提交后从固定提交构建");
}

function normalize(relativePath) {
  return relativePath.split(path.sep).join("/").replace(/^\.\//u, "");
}

function walkFiles(directory, prefix = "") {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name, "en"))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) fail(`材料包不允许符号链接：${relative}`);
    if (entry.isDirectory()) files.push(...walkFiles(absolute, relative));
    else if (entry.isFile()) files.push(relative);
    else fail(`材料包出现不支持的文件类型：${relative}`);
  }
  return files;
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function writeChecksums(packageRoot) {
  const files = walkFiles(packageRoot).filter((file) => file !== "SHA256SUMS.txt");
  fs.writeFileSync(path.join(packageRoot, "SHA256SUMS.txt"), `${files.map((file) => `${sha256(path.join(packageRoot, file))}  ${file}`).join("\n")}\n`, "utf8");
}

function verifyChecksums(packageRoot) {
  const checksumFile = path.join(packageRoot, "SHA256SUMS.txt");
  const expected = fs.readFileSync(checksumFile, "utf8").trim().split(/\r?\n/u).filter(Boolean).map((line) => {
    const match = line.match(/^([a-f0-9]{64})  (.+)$/u);
    if (!match) fail(`校验和格式无效：${line}`);
    const [, hash, relative] = match;
    if (path.isAbsolute(relative) || relative.includes("../")) fail(`校验和路径越界：${relative}`);
    if (!fs.existsSync(path.join(packageRoot, relative)) || sha256(path.join(packageRoot, relative)) !== hash) fail(`校验和不匹配：${relative}`);
    return relative;
  }).sort();
  const actual = walkFiles(packageRoot).filter((file) => file !== "SHA256SUMS.txt").sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) fail("SHA256SUMS未覆盖材料包全部文件");
}

function normalizeMetadata(directory, timestamp) {
  for (const file of walkFiles(directory)) {
    const absolute = path.join(directory, file);
    const metadata = fs.statSync(absolute);
    fs.chmodSync(absolute, metadata.mode & 0o111 ? 0o755 : 0o644);
    fs.utimesSync(absolute, timestamp, timestamp);
  }
}

function inspectMaterials(directory) {
  const failures = [];
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const swDirectories = entries.filter((entry) => entry.isDirectory() && swPattern.test(entry.name)).map((entry) => entry.name);
  const hwDirectories = entries.filter((entry) => entry.isDirectory() && hwPattern.test(entry.name)).map((entry) => entry.name);
  const swIds = swDirectories.map((name) => `SW-${name.match(swPattern)[2]}`);
  const hwIds = hwDirectories.map((name) => `HW-${name.match(hwPattern)[2]}`);
  if (swDirectories.length !== expectedSw.length) failures.push(`SW目录数量应为${expectedSw.length}，实际${swDirectories.length}`);
  if (hwDirectories.length !== expectedHw.length) failures.push(`HW目录数量应为${expectedHw.length}，实际${hwDirectories.length}`);
  for (const id of expectedSw) if (!swIds.includes(id)) failures.push(`缺少${id}`);
  for (const id of expectedHw) if (!hwIds.includes(id)) failures.push(`缺少${id}`);
  for (const [name, pattern] of [...swDirectories.map((item) => [item, swPattern]), ...hwDirectories.map((item) => [item, hwPattern])]) {
    const id = `${pattern === swPattern ? "SW" : "HW"}-${name.match(pattern)[2]}`;
    const folder = path.join(directory, name);
    const original = path.join(folder, "00_原条款与材料清单.md");
    const response = path.join(folder, `${id}_响应证明材料.docx`);
    if (!fs.existsSync(original)) failures.push(`${id}:缺少00_原条款与材料清单.md`);
    if (!fs.existsSync(response)) failures.push(`${id}:缺少响应证明材料Word`);
  }
  if (failures.length) fail(failures.join("；"));
  return { swCount: swDirectories.length, hwCount: hwDirectories.length, fileCount: walkFiles(directory).length };
}

function scanPackage(packageRoot) {
  const findings = [];
  const allowlist = loadSecretAllowlist(root);
  for (const relative of walkFiles(packageRoot)) {
    const absolute = path.join(packageRoot, relative);
    if (!textExtensions.has(path.extname(relative).toLowerCase()) || fs.statSync(absolute).size > 5 * 1024 * 1024) continue;
    const content = fs.readFileSync(absolute);
    if (content.includes(0)) continue;
    const packageFindings = scanText(relative, content.toString("utf8"));
    const remapped = applySecretAllowlist(packageFindings, allowlist);
    findings.push(...remapped);
  }
  if (findings.length) fail(`材料包密钥扫描失败：${findings.map((item) => `${item.path}[${item.rule}:${item.fingerprint}]`).join(", ")}`);
}

function copyFromArchive(sourceRoot, sourcePath, destinationRoot, destinationPath) {
  const source = path.join(sourceRoot, sourcePath);
  if (!fs.existsSync(source)) fail(`固定提交缺少材料：${sourcePath}`);
  const destination = path.join(destinationRoot, destinationPath);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true });
}

function normalizeMaterialMarkdown(content, materialRoot, file) {
  let normalized = content
    .replaceAll("当前共享工作区", "本材料包对应版本")
    .replaceAll("当前工作树", "本材料包版本")
    .replaceAll("收口队列", "技术范围说明")
    .replaceAll("本次只读核对", "本次材料整理")
    .replaceAll("本轮", "本版本")
    .replaceAll("本批", "本版本")
    .replaceAll("QA", "质量核验")
    .replaceAll("qa/", "验收证据目录/")
    .replaceAll("主线程", "供应方项目负责人")
    .replaceAll("子任务", "实施任务")
    .replaceAll("待办", "后续实施事项")
    .replaceAll("我方", "供应方")
    .replaceAll("我们需", "供应方需")
    .replaceAll("我们需要", "供应方需要")
    .replaceAll("我们", "供应方")
    .replaceAll("甲方", "采购人")
    .replaceAll("负责人", "项目负责人");
  normalized = normalized.replace(/\[([^\]]+)\]\(([^)]+)\)/gu, (match, label, target) => {
    if (/^(?:https?:|mailto:|#)/iu.test(target)) return match;
    const cleanTarget = target.split(/[?#]/u, 1)[0].replace(/^<|>$/gu, "");
    const resolved = path.resolve(path.dirname(file), cleanTarget);
    const relative = path.relative(materialRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(resolved)) return label;
    return match;
  });
  return normalized;
}

function pruneAndNormalizeMaterials(materialRoot) {
  const remove = [
    "D-06_当前工作树候选状态说明_20261004.md",
    "SHA256SUMS.txt",
    "00_总说明与确认文件/响应证明材料",
    "00_总说明与确认文件/学科学术资源引擎需求_原始版.docx",
    "00_总说明与确认文件/学科学术资源引擎需求_第五部分最小修改稿_20260914.docx",
    "00_总说明与确认文件/第五部分响应证明材料逐项核查报告_20260914.docx",
    "00_总说明与确认文件/第五部分证明材料待确认清单_20260914.docx",
    "2.21_SW-21_智能问答/runtime/E27-chat-attempt.png",
    "2.21_SW-21_智能问答/runtime/supplement.json"
  ];
  for (const relative of remove) fs.rmSync(path.join(materialRoot, relative), { recursive: true, force: true });
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        fs.writeFileSync(absolute, normalizeMaterialMarkdown(
          fs.readFileSync(absolute, "utf8"), materialRoot, absolute
        ), "utf8");
      }
    }
  };
  visit(materialRoot);
  fs.writeFileSync(path.join(materialRoot, "00_先读我.md"), `# 第五部分响应证明材料逐项文件夹

本目录按技术条款建立 SW-01 至 SW-25、HW-01 至 HW-08 共 33 个独立文件夹。每个文件夹包含对应条款、响应证明材料、核验/验收方式和可用附件。

## 使用顺序

1. 阅读条款文件夹中的 \`00_原条款与材料清单.md\`，确认采购要求、响应证明材料和核验方式。
2. 阅读 \`01_当前实现与补证状态.md\`，了解本项实现说明、证明范围和需要在正式文件中补充的字段。
3. 打开同目录的响应证明材料 Word 文件，并按清单整理正式投标附件。
4. 硬件条款中的厂家回填表用于记录品牌、型号、配置、出处和页码；正式响应应以对应制造商资料为准。

目录中的截图、导出文件、接口样例和测试数据用于说明字段形态与功能路径。涉及目标环境、厂家设备、认证系统或外部接口的内容，应在对应环境取得正式材料后纳入最终应答文件。

\`逐项目录.csv\`提供条款到文件夹和 Word 文件的索引；包根目录的 \`SHA256SUMS.txt\`用于核验本材料包完整性。
`, "utf8");
}

function writeSupportDocuments(packageRoot, inventory) {
  const supportRoot = path.join(packageRoot, "support");
  fs.mkdirSync(path.join(supportRoot, "technical"), { recursive: true });
  fs.writeFileSync(path.join(supportRoot, "README.md"), `# 技术材料使用说明

本目录提供逐项响应证明材料的索引、接口目录、字段清单、导出格式、权限矩阵、统计口径和依赖许可参考。

## 文件说明

- \`../materials/第五部分响应证明材料_逐项文件夹版_0915/\`：SW-01 至 SW-25、HW-01 至 HW-08 逐项材料。
- \`technical/api-catalog.csv\`：后端 tRPC 过程目录。
- \`technical/schema-fields.csv\`：数据库字段参考。
- \`technical/导出格式与范围.csv\`：可导出对象、格式和范围参考。
- \`technical/角色权限矩阵.csv\`：访问角色和操作范围参考。
- \`technical/统计指标口径.csv\`：管理端统计指标定义。
- \`technical/dependency-licenses.csv\`：软件依赖许可参考。

接口、字段和导出材料应与最终技术应答文本、部署版本和目标环境配置保持一致。目标系统地址、认证参数、厂家设备信息和现场验收记录由正式实施阶段填写。
`, "utf8");
  fs.writeFileSync(path.join(supportRoot, "技术材料使用说明.md"), `# 技术材料使用说明

本包用于编制和核对技术应答文件。每项材料均保留条款编号、采购要求、响应证明材料和核验/验收方式的对应关系。

响应文件定稿时，应将 Word 响应说明、软件界面/接口/字段附件、硬件厂家资料和目标环境验收记录按招标文件要求编排。样例、合成数据和方案性说明不得替代制造商证明、正式接口联调记录或现场设备记录。

当前材料目录统计：${inventory.swCount} 项软件条款、${inventory.hwCount} 项硬件条款，共 ${inventory.fileCount} 个文件。
`, "utf8");
  fs.writeFileSync(path.join(supportRoot, "运行数据导出接口说明.md"), `# 运行数据导出接口说明

系统提供资源检索结果、可见图谱、审计日志和科研文稿等对象的受控导出能力，并支持通过服务端配置的标准接口封装导出结果。字段、格式、权限和范围以材料包中的 CSV 参考文件及源码接口定义为准。

外部系统接入前应确认目标地址、身份认证、字段映射、超时、重试和幂等规则。未配置目标地址时可使用 dry-run 检查请求信封，不会向外部系统发送数据。正式联调应保存脱敏的请求、响应、映射和验收记录。
`, "utf8");
}

function main() {
  const { commit, browserEvidence } = parseCommit();
  assertCleanWorktree();
  run(process.execPath, [path.join(root, "scripts/scan-secrets.mjs")], { stdio: "inherit" });
  const shortCommit = commit.slice(0, 12);
  const packageName = `university-library-subject-agent-tender-materials-${shortCommit}`;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "subject-agent-tender-"));
  const sourceRoot = path.join(temporary, "source");
  const stagingRoot = path.join(temporary, "staging");
  const packageRoot = path.join(stagingRoot, packageName);
  try {
    const archive = path.join(temporary, "source.tar");
    fs.mkdirSync(sourceRoot, { recursive: true });
    run("git", ["archive", "--format=tar", `--output=${archive}`, commit]);
    run("tar", ["-xf", archive, "-C", sourceRoot]);
    const materialsDestination = path.join(packageRoot, "materials/第五部分响应证明材料_逐项文件夹版_0915");
    copyFromArchive(sourceRoot, materialsPath, packageRoot, "materials/第五部分响应证明材料_逐项文件夹版_0915");
    copyFromArchive(sourceRoot, formalMaterialsPath, packageRoot, "正式投标材料");
    inspectMaterials(materialsDestination);
    pruneAndNormalizeMaterials(materialsDestination);
    run(process.env.DOCX_PYTHON ?? "python3", [
      path.join(sourceRoot, "scripts/prepare-tender-recipient.py"),
      "--source", path.join(sourceRoot, "学科学术资源引擎需求0915.docx"),
      "--materials", materialsDestination,
      "--notes", path.join(sourceRoot, "scripts/tender-recipient-notes.json"),
      "--commit", commit
    ], { stdio: "inherit" });
    const inventory = inspectMaterials(materialsDestination);
    for (const [source, destination] of supportFiles) copyFromArchive(sourceRoot, source, packageRoot, destination);
    writeSupportDocuments(packageRoot, inventory);
    const browserVerification = copyBrowserEvidence(browserEvidence, packageRoot, commit);
    const readme = [
      "# 0915投标材料与响应证明材料包",
      "",
      `本包对应源码提交 **${commit}** 生成的0915技术材料。`,
      "",
      "- 正式投标材料/：软件功能响应证明材料汇编和硬件厂家证明材料补充清单，均提供同源PDF审阅版与DOCX可编辑母版。",
      "- materials/第五部分响应证明材料_逐项文件夹版_0915：SW-01至SW-25、HW-01至HW-08逐项目录；每项包含条款、响应说明和证明材料Word。",
      "- support/：技术材料索引、接口目录、字段清单、导出格式、权限矩阵、统计口径和依赖许可参考。",
      browserVerification ? "- support/browser-compatibility/：最新本地浏览器实测摘要、截图和导出附件，注明测试日期与源码基线。" : "- 本包未附加浏览器运行记录；浏览器响应范围以逐项说明为准。",
      "- 样例、合成数据和dry-run用于说明字段和流程，不替代制造商资料、目标环境配置或正式现场记录。",
      "- 本包不含源码、数据库、依赖目录、私有环境文件、密钥、公网地址或运行状态。",
      "",
      "## 使用边界",
      "",
      "厂家配置、认证规范、目标系统地址、联调签认、培训和试运行记录应在正式实施阶段按实际情况补入，不以样例或方案说明替代。",
      ""
    ].join("\n");
    fs.writeFileSync(path.join(packageRoot, "README.md"), readme, "utf8");
    const manifest = {
      packageFormat: "subject-agent-tender-materials",
      packageFormatVersion: 1,
      sourceCommit: commit,
      sourceCommitShort: shortCommit,
      materialsRoot: "materials/第五部分响应证明材料_逐项文件夹版_0915",
      formalMaterialsRoot: "正式投标材料",
      supportDirectory: "support",
      inventory,
      browserVerification,
      publicUrl: null,
      exclusions: "源码、数据库、依赖、构建产物、私有环境、密钥、公网地址和运行状态均不进入本包。",
      boundary: "样例和dry-run用于说明字段合同；厂家、目标环境、外部接口和现场记录按实施阶段形成正式材料。"
    };
    fs.writeFileSync(path.join(packageRoot, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    scanPackage(packageRoot);
    writeChecksums(packageRoot);
    verifyChecksums(packageRoot);
    const commitEpoch = Number(run("git", ["show", "-s", "--format=%ct", commit]).trim());
    normalizeMetadata(packageRoot, new Date(commitEpoch * 1000));

    fs.mkdirSync(releaseDirectory, { recursive: true });
    const tarPath = path.join(releaseDirectory, `${packageName}.tar`);
    const tarGzPath = `${tarPath}.gz`;
    const zipPath = path.join(releaseDirectory, `${packageName}.zip`);
    const unpackedPath = path.join(releaseDirectory, packageName);
    const artifactChecksum = path.join(releaseDirectory, `${packageName}.artifacts.sha256`);
    for (const output of [tarPath, tarGzPath, zipPath, unpackedPath, artifactChecksum]) fs.rmSync(output, { recursive: true, force: true });
    run("tar", ["-cf", tarPath, "--format", "pax", "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root", "-C", stagingRoot, packageName]);
    run("gzip", ["-n", "-f", tarPath]);
    const zipInputs = `${walkFiles(packageRoot).map((file) => `${packageName}/${file}`).join("\n")}\n`;
    execFileSync("zip", ["-X", "-q", zipPath, "-@"], { cwd: stagingRoot, input: zipInputs, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    fs.cpSync(packageRoot, unpackedPath, { recursive: true, preserveTimestamps: true });
    run("tar", ["-tzf", tarGzPath]);
    run("unzip", ["-tq", zipPath]);
    const artifactLines = [tarGzPath, zipPath].map((file) => `${sha256(file)}  ${path.basename(file)}`);
    fs.writeFileSync(artifactChecksum, `${artifactLines.join("\n")}\n`, "utf8");
    console.log(JSON.stringify({ packageName, sourceCommit: commit, unpackedPath, archives: artifactLines, artifactChecksum, verified: true }, null, 2));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
