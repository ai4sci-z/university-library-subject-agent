import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const PRIVATE_ENV = /^\.env(?:\..+)?$/;
const ENV_EXAMPLE = /(?:^|\.)example$/;
const ARTIFACT_ROOTS = [
  "frontend/dist",
  "preview",
  "test-results",
  "playwright-report",
  "frontend/test-results",
  "frontend/playwright-report"
];
const WALK_EXCLUDES = new Set([".git", ".runtime", "node_modules"]);
const TEXT_EXTENSIONS = new Set([
  "", ".cjs", ".conf", ".css", ".csv", ".html", ".js", ".json", ".jsx", ".map",
  ".md", ".mjs", ".py", ".pyi", ".sh", ".sql", ".svg", ".toml", ".ts", ".tsx", ".txt", ".xml",
  ".yaml", ".yml"
]);

const RULES = [
  { name: "private-key-block", expression: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { name: "generic-provider-key", expression: /\bsk[-_][A-Za-z0-9_-]{20,}\b/g },
  { name: "github-token", expression: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { name: "aws-access-key", expression: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: "jwt-token", expression: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "bearer-token", expression: /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}/gi },
  { name: "credential-url", expression: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]{1,80}:[^\s/@]{6,160}@[^\s"'<>]+/gi },
  {
    name: "sensitive-assignment",
    // Treat a complete ${RUNTIME_PLACEHOLDER} as one token. Stopping at its opening
    // brace would turn e.g. `mysql://root:${DB_PASSWORD}` into the false positive
    // `mysql://root:$`, while literal credentials must remain detectable.
    expression: /(?<!\$)(?:^|[\s,{])(?:export\s+)?(?:[A-Z][A-Z0-9_]*(?:API_KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL)|API_KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL|secret_key|generated_[a-z0-9_]*(?:password|secret))\s*[:=]\s*["']?((?:(?:\$\{[^}\r\n]+\})|(?:\$\([^\r\n)]*\))|[^"'\s,;}{])+)/gm,
    valueGroup: 1
  }
];

function normalizePath(value) {
  return value.split(path.sep).join("/").replace(/^\.\//, "");
}

export function isPrivateEnvPath(relativePath) {
  const name = path.posix.basename(normalizePath(relativePath));
  return PRIVATE_ENV.test(name) && !ENV_EXAMPLE.test(name);
}

function isExactRuntimeReference(value) {
  return /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value)
    || /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)
    || /^\$\{[A-Za-z_][A-Za-z0-9_]*:-\}$/.test(value)
    // `:?message` aborts interpolation; unlike `:-value`, it cannot become a credential.
    || /^\$\{[A-Za-z_][A-Za-z0-9_]*:\?[^}\r\n]*\}$/.test(value);
}

function urlPasswordIsExactRuntimeReference(value) {
  const match = value.match(/^[a-z][a-z0-9+.-]*:\/\/[^\s:/@]{1,80}:(\$\{[^}\r\n]+\}|\$[A-Za-z_][A-Za-z0-9_]*)@[^\s"'<>]+$/i);
  return Boolean(match && isExactRuntimeReference(match[1] ?? ""));
}

function isReviewedSecretGenerator(value) {
  return /^\$\(openssl rand -hex (?:20|32)\)$/.test(value);
}

function isExplicitFixtureValue(value) {
  return /^(?:placeholder|replace[-_]?me|replace[-_]with[-_][a-z0-9_-]+|change[-_]?me|your[-_][a-z0-9_-]+|(?:example|dummy|fake)[-_](?:value|credential|secret|token|key|password)(?:[-_][a-z0-9]+)*|test[-_]only[-_]placeholder[-_]not[-_]a[-_]provider[-_]key|integration[-_]test[-_]not[-_]a[-_]login[-_]secret|ci_(?:root|app)_password|test-only-(?:root|user|expert|admin)-password|test-[a-z]+-(?:user|expert|admin)-password|subject_agent_password|test_root_password|root_password|ultrasecretkey)$/i.test(value)
    || /^<[\p{Script=Han}A-Za-z0-9 _-]{1,40}(?:密码|口令|密钥|令牌|token|secret|key)>$/iu.test(value);
}

function sensitiveAssignmentIsPlaceholder(value) {
  const normalized = value.trim().replace(/^['"]|['"]$/g, "").toLowerCase();
  if (!normalized || isExactRuntimeReference(normalized) || urlPasswordIsExactRuntimeReference(normalized)
    || credentialUrlIsPlaceholder(normalized) || isReviewedSecretGenerator(normalized)) return true;
  // Any remaining interpolation is mixed with a literal prefix/suffix or a
  // non-empty fallback and can materialize a credential. Do not let generic
  // words such as ROOT_PASSWORD make that unsafe value look like a fixture.
  if (normalized.includes("${") || normalized.startsWith("$")) return false;
  return /^process\.env(?:\.[a-z_][a-z0-9_]*|\[["'][a-z_][a-z0-9_]*["']\])$/i.test(normalized)
    || /^z\.[a-z_][a-z0-9_.()]*$/i.test(normalized)
    || isExplicitFixtureValue(normalized)
    || /^(?:请填|填写|待替换)(?:[-_：:].*)?$/.test(normalized);
}

function credentialUrlIsPlaceholder(value) {
  const match = value.match(/^[a-z][a-z0-9+.-]*:\/\/[^\s:/@]{1,80}:(\$\{[^}\r\n]+\}|\$[A-Za-z_][A-Za-z0-9_]*|[^\s/@]{1,160})@([^\s/:"'<>]+)(?::\d+)?(?:\/[^\s"'<>]*)?$/i);
  if (!match) return false;
  const password = match[1] ?? "";
  const host = (match[2] ?? "").toLowerCase();
  if (isExactRuntimeReference(password)) return true;
  // 测试/文档若确需完整 URL，只允许明确占位密码配合回环或保留域名；
  // `db.example.com` 之类 host 绝不能独自把字面量凭据变成占位符。
  const reservedHost = host === "127.0.0.1" || host === "localhost"
    || host.endsWith(".invalid") || host.endsWith(".example");
  return reservedHost && isExplicitFixtureValue(password.toLowerCase());
}

function shouldSkipFinding(rule, value) {
  if (rule === "sensitive-assignment") return sensitiveAssignmentIsPlaceholder(value);
  if (rule === "credential-url") return credentialUrlIsPlaceholder(value);
  // 私钥、provider/GitHub/AWS/JWT/Bearer 都是强签名；不得因正文中任意出现
  // test/example/dummy 等词就跳过。合成夹具应拆分构造或走精确 allowlist。
  return false;
}

export function secretFingerprint(rule, value) {
  return createHash("sha256").update(`${rule}\0${value}`).digest("hex").slice(0, 16);
}

export function scanText(relativePath, text) {
  const findings = [];
  for (const rule of RULES) {
    rule.expression.lastIndex = 0;
    for (const match of text.matchAll(rule.expression)) {
      const value = rule.valueGroup ? match[rule.valueGroup] ?? "" : match[0];
      if (rule.name === "sensitive-assignment" && value.length < 8) continue;
      if (shouldSkipFinding(rule.name, value)) continue;
      findings.push({
        path: normalizePath(relativePath),
        rule: rule.name,
        fingerprint: secretFingerprint(rule.name, value)
      });
    }
  }
  return findings;
}

function git(root, args, options = {}) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: options.buffer ? null : "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function nulPaths(value) {
  return String(value).split("\0").filter(Boolean).map(normalizePath);
}

function walkFiles(root, relativeRoot, options = {}) {
  const absoluteRoot = path.join(root, relativeRoot);
  if (!fs.existsSync(absoluteRoot)) return [];
  const files = [];
  const visit = (absolute, relative) => {
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || WALK_EXCLUDES.has(entry.name)) continue;
      const childAbsolute = path.join(absolute, entry.name);
      const childRelative = normalizePath(path.join(relative, entry.name));
      if (entry.isDirectory()) {
        if (options.shouldVisitDirectory?.(childRelative) === false) continue;
        visit(childAbsolute, childRelative);
      }
      else if (entry.isFile()) files.push(childRelative);
    }
  };
  visit(absoluteRoot, normalizePath(relativeRoot));
  return files;
}

function isTextCandidate(relativePath) {
  const basename = path.posix.basename(relativePath);
  return basename === "Dockerfile" || basename.endsWith(".Dockerfile")
    || TEXT_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase());
}

function dockerIgnorePatterns(root) {
  const ignorePath = path.join(root, ".dockerignore");
  if (!fs.existsSync(ignorePath)) return [];
  return fs.readFileSync(ignorePath, "utf8").split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

function dockerPatternMatches(relativePath, rawPattern) {
  const normalizedPath = normalizePath(relativePath).replace(/^\/+/, "");
  let pattern = rawPattern.replace(/^!/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!pattern || pattern === ".") return false;
  if (!pattern.includes("/")) pattern = `**/${pattern}`;
  return path.matchesGlob(normalizedPath, pattern) || path.matchesGlob(`./${normalizedPath}`, pattern);
}

export function isDockerIgnored(relativePath, patterns) {
  const normalizedPath = normalizePath(relativePath).replace(/^\/+|\/+$/g, "");
  const parent = path.posix.dirname(normalizedPath);
  // Docker 不会遍历已排除父目录，因此 child negation 不能越过仍被排除的父级；
  // 要重新纳入文件，必须让父目录本身保持在 context 中（例如 dir/* + !dir/a）。
  if (parent !== "." && parent !== normalizedPath && isDockerIgnored(parent, patterns)) return true;
  let ignored = false;
  for (const rawPattern of patterns) {
    if (!dockerPatternMatches(normalizedPath, rawPattern)) continue;
    ignored = !rawPattern.startsWith("!");
  }
  return ignored;
}

export function collectSecretScanTargets(root, options = {}) {
  const targets = [];
  const targetByKey = new Map();
  const add = (target) => {
    const key = `${target.source}\0${target.path}`;
    const existing = targetByKey.get(key);
    if (existing) return existing;
    targetByKey.set(key, target);
    targets.push(target);
    return target;
  };
  const historyRef = options.historyBaseline;
  if (historyRef) {
    const paths = nulPaths(git(root, ["ls-tree", "-r", "--name-only", "-z", historyRef]));
    for (const relativePath of paths) {
      if (isPrivateEnvPath(relativePath)) add({ path: relativePath, source: "history", pathOnlyRule: "private-env-history" });
      else if (isTextCandidate(relativePath)) add({ path: relativePath, source: "history", gitRef: historyRef });
    }
    return targets.sort((a, b) => `${a.path}:${a.source}`.localeCompare(`${b.path}:${b.source}`));
  }

  const tracked = nulPaths(git(root, ["ls-files", "-z"]));
  for (const relativePath of tracked) {
    if (isPrivateEnvPath(relativePath)) add({ path: relativePath, source: "tracked", pathOnlyRule: "private-env-tracked" });
    else if (isTextCandidate(relativePath)) add({ path: relativePath, source: "tracked" });
  }
  const staged = nulPaths(git(root, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]));
  for (const relativePath of staged) {
    if (isPrivateEnvPath(relativePath)) add({ path: relativePath, source: "staged", pathOnlyRule: "private-env-staged" });
    else if (isTextCandidate(relativePath)) add({ path: relativePath, source: "staged", staged: true });
  }
  for (const artifactRoot of ARTIFACT_ROOTS) {
    for (const relativePath of walkFiles(root, artifactRoot)) {
      if (isPrivateEnvPath(relativePath)) continue;
      if (isTextCandidate(relativePath)) add({ path: relativePath, source: "artifact" });
    }
  }
  const patterns = dockerIgnorePatterns(root);
  // Docker build 使用工作树而不是 Git 索引：未跟踪源码同样会被发送到 daemon，
  // backend/ 与 frontend/ 还会被 Dockerfile 整目录 COPY。必须从有效 context
  // 枚举所有文本，而不能用 tracked/staged 清单冒充 build-context 扫描。
  for (const relativePath of walkFiles(root, ".", {
    // 已忽略且不存在可能重新纳入其后代的 negation 时，连目录内容都不枚举。
    // 这既避免读取本地交付资产，也防止大型忽略目录拖慢发布门禁。
    shouldVisitDirectory(relativeDirectory) {
      return !isDockerIgnored(relativeDirectory, patterns);
    }
  })) {
    if (isDockerIgnored(relativePath, patterns)) continue;
    if (isPrivateEnvPath(relativePath)) {
      add({ path: relativePath, source: "docker-context", pathOnlyRule: "private-env-in-docker-context" });
    } else if (isTextCandidate(relativePath)) {
      // tracked 默认读取的就是当前 working-tree 字节，与 Docker context 完全相同；
      // 复用该目标避免整仓双读。staged 仍从 Git index 独立读取，不能合并。
      const trackedTarget = targetByKey.get(`tracked\0${relativePath}`);
      if (trackedTarget && !trackedTarget.pathOnlyRule) trackedTarget.dockerContext = true;
      else add({ path: relativePath, source: "docker-context" });
    }
  }
  return targets.sort((a, b) => `${a.path}:${a.source}`.localeCompare(`${b.path}:${b.source}`));
}

function readTarget(root, target, onRead) {
  if (target.pathOnlyRule) return null;
  const inDockerContext = target.source === "docker-context" || target.dockerContext === true;
  let content;
  if (target.staged) content = git(root, ["show", `:${target.path}`], { buffer: true });
  else if (target.gitRef) content = git(root, ["show", `${target.gitRef}:${target.path}`], { buffer: true });
  else {
    try {
      const absolutePath = path.join(root, target.path);
      const metadata = fs.statSync(absolutePath);
      if (metadata.size > MAX_TEXT_BYTES) {
        return inDockerContext
          ? { text: null, pathOnlyRule: "oversized-text-candidate-in-docker-context" }
          : { text: null };
      }
      content = fs.readFileSync(absolutePath);
    } catch (error) {
      // Playwright replaces/cleans its result directories atomically. An optional artifact can
      // legitimately disappear after discovery; tracked/staged/Docker-context targets remain
      // fail-closed and must never use this exception.
      if (target.source === "artifact" && error?.code === "ENOENT") return { text: null };
      throw error;
    }
  }
  if (content.length > MAX_TEXT_BYTES) {
    return inDockerContext
      ? { text: null, pathOnlyRule: "oversized-text-candidate-in-docker-context" }
      : { text: null };
  }
  // 扩展名只能筛候选，不能证明正文是文本。含 NUL 的伪 .ts/.py 不解码、
  // 不进入规则扫描、也不触发 onRead；但在有效 build context 中必须按路径
  // fail-closed，防止攻击者用二进制包装绕过发布门禁。
  if (content.includes(0)) {
    return inDockerContext
      ? { text: null, pathOnlyRule: "binary-text-candidate-in-docker-context" }
      : { text: null };
  }
  onRead?.(target.path, target.source);
  return { text: content.toString("utf8") };
}

export function loadSecretAllowlist(root, relativePath = "scripts/secret-scan-allowlist.json") {
  const absolute = path.join(root, relativePath);
  if (!fs.existsSync(absolute)) return [];
  const entries = JSON.parse(fs.readFileSync(absolute, "utf8"));
  if (!Array.isArray(entries)) throw new Error("密钥扫描 allowlist 必须是数组");
  return entries.map((entry) => {
    if (!entry || typeof entry.path !== "string" || typeof entry.rule !== "string"
      || typeof entry.fingerprint !== "string" || !/^[a-f0-9]{16}$/.test(entry.fingerprint)
      || typeof entry.reason !== "string" || entry.reason.trim().length < 12) {
      throw new Error("密钥扫描 allowlist 每项必须包含精确 path/rule/fingerprint 和不少于 12 字的理由");
    }
    return { ...entry, path: normalizePath(entry.path), reason: entry.reason.trim() };
  });
}

export function applySecretAllowlist(findings, allowlist) {
  const allowed = new Set(allowlist.map((entry) => `${entry.path}\0${entry.rule}\0${entry.fingerprint}`));
  return findings.filter((finding) => !allowed.has(`${finding.path}\0${finding.rule}\0${finding.fingerprint}`));
}

export function runSecretScan(root, options = {}) {
  const findings = [];
  for (const target of collectSecretScanTargets(root, options)) {
    if (target.pathOnlyRule) {
      findings.push({
        path: target.path,
        rule: target.pathOnlyRule,
        fingerprint: secretFingerprint(target.pathOnlyRule, target.path)
      });
      continue;
    }
    const result = readTarget(root, target, options.onRead);
    if (result?.pathOnlyRule) {
      findings.push({
        path: target.path,
        rule: result.pathOnlyRule,
        fingerprint: secretFingerprint(result.pathOnlyRule, target.path)
      });
    } else if (result?.text !== null && result?.text !== undefined) {
      findings.push(...scanText(target.path, result.text));
    }
  }
  const unique = [...new Map(findings.map((finding) => [
    `${finding.path}\0${finding.rule}\0${finding.fingerprint}`, finding
  ])).values()].sort((a, b) => `${a.path}:${a.rule}:${a.fingerprint}`.localeCompare(`${b.path}:${b.rule}:${b.fingerprint}`));
  return applySecretAllowlist(unique, options.allowlist ?? loadSecretAllowlist(root));
}

export function formatSecretFindings(findings) {
  return findings.map((finding) => `${finding.path}\t${finding.rule}\t${finding.fingerprint}`).join("\n");
}
