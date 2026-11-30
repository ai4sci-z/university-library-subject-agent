import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applySecretAllowlist,
  collectSecretScanTargets,
  formatSecretFindings,
  isDockerIgnored,
  loadSecretAllowlist,
  runSecretScan,
  scanText
} from "./secret-scan-lib.mjs";

function temporaryRepository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subject-agent-secret-scan-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "scanner@test.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Secret Scanner Test"], { cwd: root });
  return root;
}

function generatedProviderKey(character = "A") {
  return ["sk", character.repeat(32)].join("-");
}

test("报告仅含路径、规则名和不可逆指纹", () => {
  const secret = generatedProviderKey();
  const findings = scanText("fixture.js", `const value = "${secret}";`);
  assert.equal(findings.length, 1);
  assert.deepEqual(Object.keys(findings[0]).sort(), ["fingerprint", "path", "rule"]);
  const output = formatSecretFindings(findings);
  assert.doesNotMatch(output, new RegExp(secret));
  assert.match(output, /^fixture\.js\tgeneric-provider-key\t[a-f0-9]{16}$/);
});

test("allowlist 必须精确绑定文件、规则、指纹且理由不能省略", () => {
  const [finding] = scanText("fixture.js", `const value = "${generatedProviderKey()}";`);
  assert.equal(applySecretAllowlist([finding], [{ ...finding, reason: "明确的合成测试凭据，不会用于外部服务" }]).length, 0);
  assert.equal(applySecretAllowlist([finding], [{ ...finding, fingerprint: "0".repeat(16), reason: "另一个值不能误伤本条发现" }]).length, 1);
  assert.equal(applySecretAllowlist([finding], [{ ...finding, path: "other.js", reason: "路径变化后不能继续沿用原有豁免" }]).length, 1);
  assert.equal(applySecretAllowlist([finding], [{ ...finding, rule: "other-rule", reason: "规则变化后不能继续沿用原有豁免" }]).length, 1);
});

test("allowlist loader 对非数组、非法指纹与缺失或过短理由一律 fail-closed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subject-agent-secret-allowlist-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const relativePath = "allowlist.json";
  const write = (value) => fs.writeFileSync(path.join(root, relativePath), JSON.stringify(value));

  write({});
  assert.throws(() => loadSecretAllowlist(root, relativePath), /必须是数组/);
  write([{ path: "fixture.js", rule: "generic-provider-key", fingerprint: "invalid", reason: "理由足够长但指纹格式错误" }]);
  assert.throws(() => loadSecretAllowlist(root, relativePath), /必须包含精确/);
  write([{ path: "fixture.js", rule: "generic-provider-key", fingerprint: "a".repeat(16) }]);
  assert.throws(() => loadSecretAllowlist(root, relativePath), /必须包含精确/);
  write([{ path: "fixture.js", rule: "generic-provider-key", fingerprint: "a".repeat(16), reason: "太短" }]);
  assert.throws(() => loadSecretAllowlist(root, relativePath), /必须包含精确/);

  const reviewed = [{
    path: "fixture.js", rule: "generic-provider-key", fingerprint: "a".repeat(16),
    reason: "明确的合成测试凭据，已核对不会进入生产运行环境"
  }];
  write(reviewed);
  assert.deepEqual(loadSecretAllowlist(root, relativePath), reviewed);
});

test("运行期数据库密码占位符不误报，但同位置硬编码凭据仍被阻断", () => {
  const variableName = ["MYSQL", "ROOT", "PASSWORD"].join("_");
  const runtimeReference = ["${", variableName, "}"].join("");
  const databasePrefix = ["mysql", "://", "root", ":"].join("");
  const databaseSuffix = ["@mysql", ":3306", "/subject_agent"].join("");
  const placeholder = scanText(
    "compose.yml",
    `MIGRATION_DATABASE_URL: ${databasePrefix}${runtimeReference}${databaseSuffix}`
  );
  assert.deepEqual(placeholder, []);

  const syntheticPassword = ["production", "root", "secret"].join("-");
  const hardcoded = scanText(
    "compose.yml",
    `MIGRATION_DATABASE_URL: ${databasePrefix}${syntheticPassword}${databaseSuffix}`
  );
  assert.ok(hardcoded.some((finding) => finding.rule === "sensitive-assignment"));
  assert.ok(hardcoded.some((finding) => finding.rule === "credential-url"));

  const unsafeValues = [
    `PASSWORD: ${runtimeReference}-suffix`,
    `PASSWORD: prefix-${runtimeReference}`,
    `MIGRATION_DATABASE_URL: ${databasePrefix}literal-${runtimeReference}${databaseSuffix}`,
    `PASSWORD: ${["${", variableName, ":-literal-fallback}"].join("")}`
  ];
  for (const [index, unsafe] of unsafeValues.entries()) {
    assert.ok(
      scanText("compose.yml", unsafe).some((finding) => finding.rule === "sensitive-assignment"),
      `第 ${index + 1} 个混合或非空默认凭据必须被阻断`
    );
  }
  assert.ok(scanText("compose.yml", unsafeValues[2]).some((finding) => finding.rule === "credential-url"));

  const bareSensitiveName = ["API", "KEY"].join("_");
  assert.ok(scanText("fixture.env", `${bareSensitiveName}=${syntheticPassword}`)
    .some((finding) => finding.rule === "sensitive-assignment"));

  const generatedName = ["generated", "jwt", "secret"].join("_");
  assert.deepEqual(scanText("deploy.sh", `${generatedName}=\"$(openssl rand -hex 32)\"`), []);
  assert.ok(scanText("deploy.sh", `${generatedName}=${syntheticPassword}`)
    .some((finding) => finding.rule === "sensitive-assignment"));
  assert.ok(scanText("deploy.sh", `${generatedName}=\"$(printf unsafe-value)\"`)
    .some((finding) => finding.rule === "sensitive-assignment"));

  for (const compactName of ["AUTHTOKEN", "DBPASSWORD", "CLIENTSECRET"]) {
    assert.ok(scanText("fixture.env", `${compactName}=${syntheticPassword}`)
      .some((finding) => finding.rule === "sensitive-assignment"));
  }

  const providerKeyWithFixtureWord = ["sk", "release-test-channel", "A".repeat(24)].join("-");
  assert.ok(scanText("fixture.ts", `const providerKey = "${providerKeyWithFixtureWord}";`)
    .some((finding) => finding.rule === "generic-provider-key"),
  "强签名不能因值内任意出现 test 单词而被泛化放行");
  const literalPasswordWithFixtureWord = ["release", "test", "credential", "B".repeat(12)].join("-");
  assert.ok(scanText("fixture.env", `PASSWORD=${literalPasswordWithFixtureWord}`)
    .some((finding) => finding.rule === "sensitive-assignment"),
  "字面量密码不能因包含 test 子串而被放行");
  const literalRemotePassword = ["remote", "credential", "C".repeat(12)].join("-");
  const remoteCredentialUrl = ["mysql", "://", "service", ":", literalRemotePassword, "@", "db.example.com", ":3306/app"].join("");
  assert.ok(scanText("fixture.ts", `const database = "${remoteCredentialUrl}";`)
    .some((finding) => finding.rule === "credential-url"),
  "保留域名不能把硬编码 credential URL 变成占位符");

  for (const explicitPlaceholder of [
    "replace-me",
    "test-only-placeholder-not-a-provider-key",
    "integration-test-not-a-login-secret"
  ]) {
    assert.deepEqual(scanText("fixture.env", `PASSWORD=${explicitPlaceholder}`), [],
      `${explicitPlaceholder} 是完整、明确的测试占位值`);
  }
});

test("默认扫描 tracked/staged 与产物，但从不读取真实 env 内容", (t) => {
  const root = temporaryRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "frontend", "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "frontend", "test-results"), { recursive: true });
  fs.writeFileSync(path.join(root, ".dockerignore"), "node_modules\n");
  fs.writeFileSync(path.join(root, "tracked.js"), "export const safe = true;\n");
  execFileSync("git", ["add", ".dockerignore", "tracked.js"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: root });
  fs.writeFileSync(path.join(root, "tracked.js"), `export const staged = "${generatedProviderKey("B")}";\n`);
  execFileSync("git", ["add", "tracked.js"], { cwd: root });
  fs.writeFileSync(path.join(root, "frontend", "dist", "app.js"), `window.value = "${generatedProviderKey("C")}";\n`);
  fs.writeFileSync(path.join(root, "frontend", "test-results", "result.json"), JSON.stringify({ token: generatedProviderKey("D") }));
  fs.writeFileSync(path.join(root, ".env"), `REAL_VALUE=${generatedProviderKey("E")}\n`);

  const readPaths = [];
  const targets = collectSecretScanTargets(root);
  assert.ok(targets.some((target) => target.source === "staged" && target.path === "tracked.js"));
  assert.ok(targets.some((target) => target.source === "artifact" && target.path === "frontend/dist/app.js"));
  assert.ok(targets.some((target) => target.pathOnlyRule === "private-env-in-docker-context" && target.path === ".env"));
  const findings = runSecretScan(root, { allowlist: [], onRead: (relativePath) => readPaths.push(relativePath) });
  assert.ok(findings.some((finding) => finding.path === "tracked.js" && finding.rule === "generic-provider-key"));
  assert.ok(findings.some((finding) => finding.path === "frontend/dist/app.js"));
  assert.ok(findings.some((finding) => finding.path === "frontend/test-results/result.json"));
  assert.ok(findings.some((finding) => finding.path === ".env" && finding.rule === "private-env-in-docker-context"));
  assert.ok(!readPaths.includes(".env"), "真实 .env 只能按路径审计，禁止读取内容");
  assert.ok(!formatSecretFindings(findings).includes(generatedProviderKey("E")));
  const trackedVersions = targets.filter((target) => target.path === "tracked.js");
  assert.deepEqual(trackedVersions.map((target) => target.source).sort(), ["staged", "tracked"],
    "working-tree context 必须复用 tracked 读取，但 staged index 仍需独立扫描");
  assert.equal(trackedVersions.find((target) => target.source === "tracked")?.dockerContext, true);
  assert.equal(readPaths.filter((relativePath) => relativePath === "tracked.js").length, 2,
    "同一 working-tree 文件只读一次，另保留一次 staged index 读取");
});

test("默认扫描有效 Docker context 中未跟踪的 backend、frontend 与 Python 文本", (t) => {
  const root = temporaryRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "backend", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "frontend", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "backend", "tools"), { recursive: true });
  fs.mkdirSync(path.join(root, "ignored"), { recursive: true });
  fs.writeFileSync(path.join(root, ".dockerignore"), [
    ".git",
    "node_modules",
    "ignored/*",
    "!ignored/reincluded.py"
  ].join("\n"));
  fs.writeFileSync(path.join(root, "tracked-safe.js"), "export const safe = true;\n");
  fs.writeFileSync(path.join(root, "backend", "tools", "tracked.py"), `API_KEY = "${generatedProviderKey("P")}"\n`);
  execFileSync("git", ["add", ".dockerignore", "tracked-safe.js", "backend/tools/tracked.py"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: root });

  const fixtures = [
    ["backend/src/untracked.ts", generatedProviderKey("B")],
    ["frontend/src/untracked.ts", generatedProviderKey("C")],
    ["backend/tools/untracked.pyi", generatedProviderKey("I")],
    ["ignored/reincluded.py", generatedProviderKey("R")]
  ];
  for (const [relativePath, secret] of fixtures) {
    fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath), `API_KEY = "${secret}"\n`);
  }
  fs.writeFileSync(path.join(root, "ignored", "excluded.ts"), `export const key = "${generatedProviderKey("X")}";\n`);

  const targets = collectSecretScanTargets(root);
  for (const relativePath of ["backend/src/untracked.ts", "frontend/src/untracked.ts", "backend/tools/untracked.pyi", "ignored/reincluded.py"]) {
    assert.ok(
      targets.some((target) => target.source === "docker-context" && target.path === relativePath),
      `${relativePath} 必须作为有效 Docker context 文本进入默认扫描`
    );
  }
  assert.ok(
    targets.some((target) => target.source === "tracked" && target.path === "backend/tools/tracked.py"
      && target.dockerContext === true),
    "tracked Python 必须复用 working-tree 读取并保留实际 build context 标记"
  );
  assert.ok(!targets.some((target) => target.path === "ignored/excluded.ts"), "被 .dockerignore 排除的文件不得冒充 build context");

  const findings = runSecretScan(root, { allowlist: [] });
  for (const relativePath of [
    "backend/src/untracked.ts",
    "frontend/src/untracked.ts",
    "backend/tools/tracked.py",
    "backend/tools/untracked.pyi",
    "ignored/reincluded.py"
  ]) {
    assert.ok(
      findings.some((finding) => finding.path === relativePath && finding.rule === "generic-provider-key"),
      `${relativePath} 中的合成凭据必须被阻断`
    );
  }
  assert.ok(!findings.some((finding) => finding.path === "ignored/excluded.ts"));
  assert.ok(findings.every((finding) => !path.isAbsolute(finding.path)));
  assert.ok(!formatSecretFindings(findings).includes(root), "报告不得包含临时仓库绝对路径");
});

test("Docker ignore 目录规则作用于后代，最后一个匹配的 negation 决定结果", () => {
  const patterns = [
    "backend/generated",
    "frontend/src/*",
    "!frontend/src/keep.py",
    "frontend/src/keep.py",
    "!frontend/src/keep.py"
  ];
  assert.equal(isDockerIgnored("backend/generated/leak.ts", patterns), true, "目录规则必须排除全部后代");
  assert.equal(isDockerIgnored("backend/generated/nested/leak.py", patterns), true);
  assert.equal(isDockerIgnored("backend/src/safe.ts", patterns), false);
  assert.equal(isDockerIgnored("frontend/src/drop.ts", patterns), true);
  assert.equal(isDockerIgnored("frontend/src/keep.py", patterns), false, "最后一个精确 negation 必须重新纳入文件");
});

test("项目 Docker context 精确排除本地五站交付资产但不隐藏产品源码", () => {
  const patterns = fs.readFileSync(new URL("../.dockerignore", import.meta.url), "utf8")
    .split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const protectedPaths = [
    ".tmp_five_sites/new-thread-prompt.txt",
    "scripts/add_verified_missing_records.py",
    "scripts/audit_excluded_candidates.py",
    "scripts/audit_five_sites_dates.py",
    "scripts/dedupe_same_source_title.py",
    "scripts/package_five_sites_delivery.py",
    "scripts/rebuild_five_sites_after_date_audit.py",
    "scripts/repair_five_sites_workbook.py",
    "scripts/repair_images_by_url.py",
    "学科智能体项目-全岗位联合Review与改进路线图.md",
    "学科智能体项目.zip"
  ];
  for (const relativePath of protectedPaths) {
    assert.equal(isDockerIgnored(relativePath, patterns), true, `${relativePath} 不得进入产品 build context`);
  }
  for (const relativePath of [
    "scripts/scan-secrets.mjs",
    "backend/src/index.ts",
    "frontend/src/App.tsx",
    "backend/tests/fixtures/word-artifact/generate_fixture.py"
  ]) {
    assert.equal(isDockerIgnored(relativePath, patterns), false, `${relativePath} 仍须受有效 context/源码门禁覆盖`);
  }
});

test("Docker context 中真实 env 类路径只按路径阻断且绝不读取正文", (t) => {
  const root = temporaryRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, ".dockerignore"), ".git\nnode_modules\n");
  fs.writeFileSync(path.join(root, "tracked.js"), "export const safe = true;\n");
  execFileSync("git", ["add", ".dockerignore", "tracked.js"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: root });
  const privateEnvSecret = generatedProviderKey("V");
  fs.writeFileSync(path.join(root, ".env.production"), `PROVIDER_API_KEY=${privateEnvSecret}\n`);

  const readPaths = [];
  const findings = runSecretScan(root, {
    allowlist: [],
    onRead(relativePath, source) { readPaths.push(`${source}:${relativePath}`); }
  });
  assert.ok(findings.some((finding) => finding.path === ".env.production"
    && finding.rule === "private-env-in-docker-context"));
  assert.ok(!readPaths.some((entry) => entry.endsWith(":.env.production")), "真实 env 内容不得进入读取回调");
  assert.ok(!formatSecretFindings(findings).includes(privateEnvSecret), "失败输出不得包含真实 env 正文");
});

test("Docker context 的超大文本候选与二进制伪扩展名只按路径失败且不进入文本扫描", (t) => {
  const root = temporaryRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "backend", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, ".dockerignore"), ".git\nnode_modules\n");
  fs.writeFileSync(path.join(root, "tracked.js"), "export const safe = true;\n");
  execFileSync("git", ["add", ".dockerignore", "tracked.js"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: root });

  const binarySecret = generatedProviderKey("N");
  const binaryPath = "backend/src/binary-disguised.ts";
  fs.writeFileSync(path.join(root, binaryPath), Buffer.concat([
    Buffer.from(`export const key = "${binarySecret}";\n`, "utf8"),
    Buffer.from([0]),
    Buffer.from("binary-tail", "utf8")
  ]));
  const oversizedPath = "backend/src/oversized.pyi";
  fs.writeFileSync(path.join(root, oversizedPath), Buffer.alloc(5 * 1024 * 1024 + 1, 0x41));

  const readPaths = [];
  const findings = runSecretScan(root, {
    allowlist: [],
    onRead(relativePath, source) { readPaths.push(`${source}:${relativePath}`); }
  });
  assert.ok(findings.some((finding) => finding.path === binaryPath
    && finding.rule === "binary-text-candidate-in-docker-context"));
  assert.ok(findings.some((finding) => finding.path === oversizedPath
    && finding.rule === "oversized-text-candidate-in-docker-context"));
  assert.ok(!findings.some((finding) => finding.path === binaryPath && finding.rule === "generic-provider-key"),
    "二进制正文不得送入正则规则扫描");
  assert.ok(!readPaths.some((entry) => entry.endsWith(`:${binaryPath}`)), "二进制候选不得触发文本读取回调");
  assert.ok(!readPaths.some((entry) => entry.endsWith(`:${oversizedPath}`)), "超大候选不得触发文本读取回调");
  const output = formatSecretFindings(findings);
  assert.doesNotMatch(output, new RegExp(binarySecret));
  assert.match(output, new RegExp(`${binaryPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\tbinary-text-candidate-in-docker-context\\t[a-f0-9]{16}`));
  assert.match(output, new RegExp(`${oversizedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\toversized-text-candidate-in-docker-context\\t[a-f0-9]{16}`));
});

test("history baseline 只扫描显式 ref 的单一快照", (t) => {
  const root = temporaryRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "baseline.js"), `export const value = "${generatedProviderKey("F")}";\n`);
  execFileSync("git", ["add", "baseline.js"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: root });
  const findings = runSecretScan(root, { historyBaseline: "HEAD", allowlist: [] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].path, "baseline.js");
});

test("Playwright 产物在发现后被清理不会制造发布假红", (t) => {
  const root = temporaryRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "frontend", "test-results", ".last-run.json");
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  // 该用例验证的是可选测试产物竞态；若产物仍属于 Docker context，构建输入在
  // 扫描后消失必须 fail-closed，不能套用 artifact 的可消失例外。
  fs.writeFileSync(path.join(root, ".dockerignore"), ".git\nfrontend/test-results\n");
  fs.writeFileSync(path.join(root, "tracked.js"), "export const safe = true;\n");
  execFileSync("git", ["add", ".dockerignore", "tracked.js"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "baseline"], { cwd: root });
  fs.writeFileSync(artifact, JSON.stringify({ status: "passed" }));

  const findings = runSecretScan(root, {
    allowlist: [],
    onRead(relativePath, source) {
      if (source === "artifact" && relativePath === "frontend/test-results/.last-run.json") {
        fs.rmSync(artifact);
      }
    }
  });
  assert.deepEqual(findings, []);
});
