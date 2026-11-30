import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { z } from "zod";

export const RESEARCH_PYTHON_CODE_ARTIFACT_SCHEMA_VERSION = "research-python-code-artifact.v1";
export const RESEARCH_PYTHON_CODE_VALIDATION_SCHEMA_VERSION = "research-python-code-validation.v1";
export const RESEARCH_PYTHON_CODE_VALIDATOR_VERSION = "cpython-static-contract.v1";
export const RESEARCH_PYTHON_MANUAL_AUTHOR_ALIAS = "manual-user-authored";
export const RESEARCH_PYTHON_MANUAL_PROMPT_VERSION = "manual-user-input.v1";
export const RESEARCH_PYTHON_CODE_API_VERSION = "research-code-api.v1";

const MAX_CODE_CHARACTERS = 200_000;
const MAX_CODE_BYTES = 512_000;
// 静态分析器只允许调用镜像内由运维安装的绝对 CPython 路径。不能依赖 PATH，
// 更不能让浏览器/API 传 binary；否则部署机上的同名程序可能劫持验证进程。
const STATIC_PYTHON_BINARY = "/usr/bin/python3";
const ASYNC_AST_MAX_CONCURRENCY = 2;
const ASYNC_AST_MAX_QUEUE = 32;
const ASYNC_AST_QUEUE_TIMEOUT_MS = 10_000;
const ASYNC_AST_PROCESS_TIMEOUT_MS = 5_000;
const ASYNC_AST_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const stableId = z.string().trim().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/);
const identifier = z.string().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const boundedText = z.string().trim().min(1).max(2_000);
const relativePythonFile = z.string().min(1).max(240)
  .regex(/^[^\0\r\n]+\.py$/)
  .refine((value) => !isAbsolutePath(value) && !value.split(/[\\/]/).includes(".."), "Python 文件必须是无上级跳转的相对路径");

const dependencySchema = z.object({
  name: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  versionConstraint: z.string().min(3).max(120)
    .regex(/^==[0-9][A-Za-z0-9.+_-]*$/, "首片要求无通配符的精确依赖版本（==x.y.z）"),
  importNames: z.array(identifier).min(1).max(32)
}).strict();

const inputSchema = z.object({
  name: identifier,
  kind: z.enum(["argument", "stdin", "file", "environment"]),
  dataType: z.string().trim().min(1).max(160),
  required: z.boolean(),
  description: boundedText,
  path: z.string().min(1).max(1_000).optional(),
  example: z.union([z.string().max(4_000), z.number().finite(), z.boolean(), z.null()]).optional()
}).strict().superRefine((value, ctx) => {
  if (value.kind === "file" && value.path === undefined) {
    ctx.addIssue({ code: "custom", path: ["path"], message: "file 输入必须声明 path" });
  }
  if (value.kind !== "file" && value.path !== undefined) {
    ctx.addIssue({ code: "custom", path: ["path"], message: "只有 file 输入可以声明 path" });
  }
});

const outputSchema = z.object({
  name: identifier,
  kind: z.enum(["return", "stdout", "file"]),
  dataType: z.string().trim().min(1).max(160),
  description: boundedText,
  path: z.string().min(1).max(1_000).optional()
}).strict().superRefine((value, ctx) => {
  if (value.kind === "file" && value.path === undefined) {
    ctx.addIssue({ code: "custom", path: ["path"], message: "file 输出必须声明 path" });
  }
  if (value.kind !== "file" && value.path !== undefined) {
    ctx.addIssue({ code: "custom", path: ["path"], message: "只有 file 输出可以声明 path" });
  }
});

const seedSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("fixed"),
    value: z.union([z.number().int().safe(), z.string().min(1).max(160)]),
    appliesTo: z.array(z.string().trim().min(1).max(128)).min(1).max(32)
  }).strict(),
  z.object({
    mode: z.literal("not_applicable"),
    rationale: boundedText
  }).strict()
]);

const entrypointSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("script"), file: relativePythonFile }).strict(),
  z.object({ kind: z.literal("function"), file: relativePythonFile, callable: identifier }).strict()
]);

const researchPythonCodeArtifactInputShape = {
  schemaVersion: z.literal(RESEARCH_PYTHON_CODE_ARTIFACT_SCHEMA_VERSION),
  language: z.literal("python"),
  code: z.string().min(1).max(MAX_CODE_CHARACTERS),
  entrypoint: entrypointSchema,
  runtime: z.object({
    implementation: z.literal("cpython"),
    pythonVersion: z.string().regex(/^3\.(?:1[0-9]|[89])(?:\.\d+)?$/),
    runCommand: z.array(z.string().min(1).max(240)
      .refine((value) => !/[\0\r\n;&|`$<>]/.test(value), "运行参数不能包含 shell 控制符或控制换行")).min(2).max(32)
  }).strict(),
  dependencies: z.array(dependencySchema).max(256),
  inputs: z.array(inputSchema).max(256),
  outputs: z.array(outputSchema).min(1).max(256),
  seed: seedSchema,
  assumptions: z.array(boundedText).min(1).max(100)
} as const;

const provenanceSchema = z.object({
  modelAlias: stableId,
  promptVersion: stableId,
  toolVersion: stableId,
  sourceRevisionIds: z.array(stableId).max(10_000),
  generationRequestHash: z.string().regex(/^[0-9a-f]{64}$/)
}).strict();

function refineResearchPythonCodeArtifact(
  value: z.infer<z.ZodObject<typeof researchPythonCodeArtifactInputShape>>,
  ctx: z.RefinementCtx
): void {
  const firstCommand = value.runtime.runCommand[0]!.split(/[\\/]/).at(-1) ?? "";
  if (!/^python(?:3(?:\.\d+)?)?$/.test(firstCommand)) {
    ctx.addIssue({ code: "custom", path: ["runtime", "runCommand", 0], message: "首片只接受直接 CPython 命令，不接受 shell/任务运行器" });
  }
  if (!value.runtime.runCommand.includes(value.entrypoint.file)) {
    ctx.addIssue({ code: "custom", path: ["runtime", "runCommand"], message: "运行命令必须显式包含 entrypoint 文件" });
  }
  addDuplicateIssues(value.dependencies.flatMap((item) => item.importNames), ["dependencies"], ctx);
  addDuplicateIssues(value.inputs.map((item) => item.name), ["inputs"], ctx);
  addDuplicateIssues(value.outputs.map((item) => item.name), ["outputs"], ctx);
}

// 浏览器/API 只能提交人工编写的代码契约，不得提交或暗示模型、工具及上游
// revision 血缘。provenance 由服务端在进入静态验证前统一铸造。
export const researchPythonCodeArtifactInputSchema = z.object(researchPythonCodeArtifactInputShape)
  .strict().superRefine(refineResearchPythonCodeArtifact);
export type ResearchPythonCodeArtifactInput = z.infer<typeof researchPythonCodeArtifactInputSchema>;

export const researchPythonCodeArtifactSchema = z.object({
  ...researchPythonCodeArtifactInputShape,
  provenance: provenanceSchema
}).strict().superRefine(refineResearchPythonCodeArtifact);

export type ResearchPythonCodeArtifact = z.infer<typeof researchPythonCodeArtifactSchema>;

export type ResearchCodeRiskLevel = "low" | "moderate" | "high" | "critical";
export type ResearchCodeFindingCategory =
  | "dependency"
  | "io"
  | "absolute_path"
  | "file_operation"
  | "network"
  | "process"
  | "dynamic_execution"
  | "credential_access"
  | "unsafe_deserialization"
  | "relative_import"
  | "entrypoint";

export interface ResearchCodeFinding {
  code: string;
  category: ResearchCodeFindingCategory;
  severity: ResearchCodeRiskLevel;
  line: number | null;
  column: number | null;
  symbol: string;
  message: string;
}

export interface ResearchPythonCodeValidationResult {
  schemaVersion: typeof RESEARCH_PYTHON_CODE_VALIDATION_SCHEMA_VERSION;
  artifactHash: string;
  validationHash: string;
  status: "passed" | "passed_with_warnings" | "failed";
  riskLevel: ResearchCodeRiskLevel;
  executionPerformed: false;
  executableClaimAllowed: boolean;
  syntax: {
    engine: "cpython_compile_ast";
    engineVersion: string | null;
    status: "passed" | "failed" | "unavailable";
    diagnostics: Array<{ code: string; line: number | null; column: number | null; message: string }>;
  };
  dependencies: {
    importedModules: string[];
    declaredImportNames: string[];
    undeclaredImports: string[];
    unusedDeclarations: string[];
    relativeImports: string[];
  };
  io: {
    observedInputs: string[];
    observedOutputs: string[];
    undeclaredInputs: string[];
    undeclaredOutputs: string[];
    unobservedRequiredInputs: string[];
  };
  findings: ResearchCodeFinding[];
  provenance: ResearchPythonCodeArtifact["provenance"] & {
    validatorVersion: typeof RESEARCH_PYTHON_CODE_VALIDATOR_VERSION;
    syntaxEngine: "cpython_compile_ast";
    syntaxEngineVersion: string | null;
  };
}

export type ResearchCodeArtifactErrorCode = "invalid_artifact" | "invalid_encoding" | "code_too_large" | "syntax_engine_failed";

export class ResearchCodeArtifactError extends Error {
  constructor(public readonly code: ResearchCodeArtifactErrorCode, message: string) {
    super(message);
    this.name = "ResearchCodeArtifactError";
  }
}

interface PythonImportObservation {
  module: string;
  root: string;
  relative: boolean;
  line: number;
  column: number;
  stdlib: boolean;
}

interface PythonCallObservation {
  name: string;
  line: number;
  column: number;
  stringArgs: Array<{ index: number; value: string }>;
  stringKeywords: Record<string, string>;
  receiverString: string | null;
}

interface PythonFunctionObservation {
  name: string;
  args: string[];
  hasReturnValue: boolean;
  line: number;
}

interface PythonAstReport {
  ok: boolean;
  engineVersion: string;
  syntaxError?: { message: string; line: number | null; column: number | null };
  imports: PythonImportObservation[];
  calls: PythonCallObservation[];
  functions: PythonFunctionObservation[];
  sensitiveAccesses: Array<{ name: string; key: string | null; line: number; column: number }>;
}

const PYTHON_STATIC_ANALYZER = String.raw`
import ast, importlib.util, json, os, platform, sys, sysconfig

source = sys.stdin.read()

def is_stdlib(root):
    names = getattr(sys, "stdlib_module_names", None)
    if names is not None:
        return root in names
    if root in sys.builtin_module_names:
        return True
    try:
        spec = importlib.util.find_spec(root)
    except (ImportError, AttributeError, ValueError):
        return False
    origin = getattr(spec, "origin", None) if spec is not None else None
    if origin in ("built-in", "frozen"):
        return True
    if not origin:
        return False
    stdlib = os.path.realpath(sysconfig.get_paths().get("stdlib", ""))
    candidate = os.path.realpath(origin)
    return bool(stdlib) and candidate.startswith(stdlib + os.sep) and "site-packages" not in candidate

def qualified_name(node, aliases):
    if isinstance(node, ast.Name):
        return aliases.get(node.id, node.id)
    if isinstance(node, ast.Attribute):
        base = qualified_name(node.value, aliases)
        return (base + "." + node.attr) if base else node.attr
    if isinstance(node, ast.Call):
        return qualified_name(node.func, aliases)
    return ""

def string_value(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None

try:
    tree = compile(source, "<research-code-artifact>", "exec", flags=ast.PyCF_ONLY_AST, dont_inherit=True, optimize=0)
    compile(tree, "<research-code-artifact>", "exec", dont_inherit=True, optimize=0)
except (SyntaxError, ValueError, TypeError) as error:
    print(json.dumps({
        "ok": False,
        "engineVersion": platform.python_version(),
        "syntaxError": {
            "message": str(getattr(error, "msg", "Python syntax validation failed"))[:300],
            "line": getattr(error, "lineno", None),
            "column": getattr(error, "offset", None),
        },
        "imports": [], "calls": [], "functions": [], "sensitiveAccesses": []
    }, ensure_ascii=False, sort_keys=True))
    raise SystemExit(0)

aliases = {}
imports = []
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for alias in node.names:
            root = alias.name.split(".", 1)[0]
            aliases[alias.asname or root] = alias.name
            imports.append({"module": alias.name, "root": root, "relative": False,
                "line": node.lineno, "column": node.col_offset + 1, "stdlib": is_stdlib(root)})
    elif isinstance(node, ast.ImportFrom):
        module = node.module or ""
        root = module.split(".", 1)[0] if module else (node.names[0].name.split(".", 1)[0] if node.names else "")
        for alias in node.names:
            local = alias.asname or alias.name
            aliases[local] = ((module + ".") if module else "") + alias.name
        imports.append({"module": ("." * node.level) + module, "root": root, "relative": node.level > 0,
            "line": node.lineno, "column": node.col_offset + 1, "stdlib": node.level == 0 and is_stdlib(root)})

calls = []
for node in ast.walk(tree):
    if isinstance(node, ast.Call):
        string_args = []
        for index, argument in enumerate(node.args):
            value = string_value(argument)
            if value is not None:
                string_args.append({"index": index, "value": value[:2000]})
        string_keywords = {}
        for keyword in node.keywords:
            value = string_value(keyword.value)
            if keyword.arg is not None and value is not None:
                string_keywords[keyword.arg] = value[:2000]
        receiver_string = None
        if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Call) and node.func.value.args:
            receiver_string = string_value(node.func.value.args[0])
        calls.append({"name": qualified_name(node.func, aliases), "line": node.lineno,
            "column": node.col_offset + 1, "stringArgs": string_args, "stringKeywords": string_keywords,
            "receiverString": receiver_string[:2000] if receiver_string is not None else None})

sensitive_accesses = []
for node in ast.walk(tree):
    if isinstance(node, ast.Subscript) and qualified_name(node.value, aliases) == "os.environ":
        key = string_value(node.slice)
        sensitive_accesses.append({"name": "os.environ[]", "key": key[:2000] if key is not None else None,
            "line": node.lineno, "column": node.col_offset + 1})

functions = []
for node in tree.body:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        args = [item.arg for item in node.args.posonlyargs + node.args.args + node.args.kwonlyargs]
        if node.args.vararg: args.append(node.args.vararg.arg)
        if node.args.kwarg: args.append(node.args.kwarg.arg)
        has_return = any(isinstance(item, ast.Return) and item.value is not None for item in ast.walk(node))
        functions.append({"name": node.name, "args": args, "hasReturnValue": has_return, "line": node.lineno})

print(json.dumps({"ok": True, "engineVersion": platform.python_version(), "imports": imports,
    "calls": calls, "functions": functions, "sensitiveAccesses": sensitive_accesses}, ensure_ascii=False, sort_keys=True))
`;

function addDuplicateIssues(values: readonly string[], path: (string | number)[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const value of values) {
    const normalized = normalizePackageName(value);
    if (seen.has(normalized)) {
      ctx.addIssue({ code: "custom", path, message: `存在重复声明：${value}` });
      return;
    }
    seen.add(normalized);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

/**
 * Convert the only browser-writable code DTO into the immutable persisted DTO.
 * The request hash is computed over the strict provenance-free input on the
 * server, so a client cannot claim a model/tool identity or bind unrelated
 * manuscript/source revisions to a manual edit.
 */
export function canonicalizeManualResearchPythonCodeArtifact(value: unknown): ResearchPythonCodeArtifact {
  if (value && typeof value === "object" && "code" in value && typeof (value as { code?: unknown }).code === "string"
    && (value as { code: string }).code.length > MAX_CODE_CHARACTERS) {
    throw new ResearchCodeArtifactError("code_too_large", `Python 代码长度不能超过 ${MAX_CODE_CHARACTERS} 字符`);
  }
  const parsed = researchPythonCodeArtifactInputSchema.safeParse(value);
  if (!parsed.success) throw new ResearchCodeArtifactError("invalid_artifact", "人工 Python 代码输入不符合严格 DTO");
  validateCodeEncoding(parsed.data.code);
  const provisional = researchPythonCodeArtifactSchema.parse({
    ...parsed.data,
    provenance: {
      modelAlias: RESEARCH_PYTHON_MANUAL_AUTHOR_ALIAS,
      promptVersion: RESEARCH_PYTHON_MANUAL_PROMPT_VERSION,
      toolVersion: RESEARCH_PYTHON_CODE_API_VERSION,
      sourceRevisionIds: [],
      generationRequestHash: "0".repeat(64)
    }
  });
  const canonical = canonicalArtifact(provisional);
  const { provenance: _provenance, ...canonicalInput } = canonical;
  return {
    ...canonical,
    provenance: {
      ...canonical.provenance,
      generationRequestHash: sha256(stableJson(canonicalInput))
    }
  };
}

function normalizePackageName(value: string): string {
  return value.toLowerCase().replace(/[-_.]+/g, "-");
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function canonicalArtifact(artifact: ResearchPythonCodeArtifact): ResearchPythonCodeArtifact {
  return {
    ...artifact,
    dependencies: [...artifact.dependencies].map((item) => ({ ...item, importNames: [...item.importNames].sort() }))
      .sort((left, right) => normalizePackageName(left.name).localeCompare(normalizePackageName(right.name))),
    inputs: [...artifact.inputs].sort((left, right) => left.name.localeCompare(right.name)),
    outputs: [...artifact.outputs].sort((left, right) => left.name.localeCompare(right.name)),
    seed: artifact.seed.mode === "fixed" ? { ...artifact.seed, appliesTo: [...artifact.seed.appliesTo].sort() } : artifact.seed,
    assumptions: [...artifact.assumptions].sort(),
    provenance: { ...artifact.provenance, sourceRevisionIds: [...artifact.provenance.sourceRevisionIds].sort() }
  };
}

function validateCodeEncoding(code: string): void {
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
    throw new ResearchCodeArtifactError("code_too_large", `Python 代码 UTF-8 大小不能超过 ${MAX_CODE_BYTES} 字节`);
  }
  if (code.includes("\0") || Buffer.from(code, "utf8").toString("utf8") !== code) {
    throw new ResearchCodeArtifactError("invalid_encoding", "Python 代码包含 NUL 或不可稳定编码的 Unicode");
  }
  const firstLines = code.split(/\r?\n/, 2).join("\n");
  const coding = firstLines.match(/coding\s*[:=]\s*([-\w.]+)/i)?.[1]?.toLowerCase().replace(/[-_.]/g, "");
  if (coding && coding !== "utf8") {
    throw new ResearchCodeArtifactError("invalid_encoding", "代码文本 DTO 只接受 UTF-8 编码声明");
  }
}

function parseArtifact(value: unknown): ResearchPythonCodeArtifact {
  if (value && typeof value === "object" && "code" in value && typeof (value as { code?: unknown }).code === "string"
    && (value as { code: string }).code.length > MAX_CODE_CHARACTERS) {
    throw new ResearchCodeArtifactError("code_too_large", `Python 代码长度不能超过 ${MAX_CODE_CHARACTERS} 字符`);
  }
  const parsed = researchPythonCodeArtifactSchema.safeParse(value);
  if (!parsed.success) throw new ResearchCodeArtifactError("invalid_artifact", "Python 代码 Artifact 不符合严格 DTO");
  validateCodeEncoding(parsed.data.code);
  return parsed.data;
}

function runPythonAst(code: string): PythonAstReport {
  const process = spawnSync(STATIC_PYTHON_BINARY, ["-I", "-S", "-c", PYTHON_STATIC_ANALYZER], {
    input: code,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    shell: false,
    env: {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      PYTHONHASHSEED: "0"
    }
  });
  if (process.error || process.status !== 0 || !process.stdout) {
    throw new ResearchCodeArtifactError("syntax_engine_failed", "CPython 静态语法引擎不可用或超时");
  }
  try {
    return JSON.parse(process.stdout) as PythonAstReport;
  } catch {
    throw new ResearchCodeArtifactError("syntax_engine_failed", "CPython 静态语法引擎返回了无效结果");
  }
}

type QueuedAstValidation = {
  code: string;
  resolve: (report: PythonAstReport) => void;
  reject: (error: ResearchCodeArtifactError) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

let activeAsyncAstValidations = 0;
const queuedAsyncAstValidations: QueuedAstValidation[] = [];

function runPythonAstProcess(code: string): Promise<PythonAstReport> {
  return new Promise((resolve, reject) => {
    const child = spawn(STATIC_PYTHON_BINARY, ["-I", "-S", "-c", PYTHON_STATIC_ANALYZER], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        PYTHONHASHSEED: "0"
      }
    });
    const output: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let killedForLimit = false;
    const finish = (error?: ResearchCodeArtifactError, report?: PythonAstReport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(report!);
    };
    const timeout = setTimeout(() => {
      killedForLimit = true;
      child.kill("SIGKILL");
    }, ASYNC_AST_PROCESS_TIMEOUT_MS);
    timeout.unref?.();
    child.once("error", () => finish(new ResearchCodeArtifactError(
      "syntax_engine_failed", "CPython 静态语法引擎不可用或超时"
    )));
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > ASYNC_AST_MAX_OUTPUT_BYTES) {
        killedForLimit = true;
        child.kill("SIGKILL");
        return;
      }
      output.push(chunk);
    });
    child.once("close", (status) => {
      if (killedForLimit || status !== 0 || outputBytes === 0 || outputBytes > ASYNC_AST_MAX_OUTPUT_BYTES) {
        finish(new ResearchCodeArtifactError("syntax_engine_failed", "CPython 静态语法引擎不可用或超时"));
        return;
      }
      try {
        finish(undefined, JSON.parse(Buffer.concat(output).toString("utf8")) as PythonAstReport);
      } catch {
        finish(new ResearchCodeArtifactError("syntax_engine_failed", "CPython 静态语法引擎返回了无效结果"));
      }
    });
    child.stdin.once("error", () => {
      // close/error above owns the fixed, non-reflective failure classification.
    });
    child.stdin.end(code, "utf8");
  });
}

function pumpAsyncAstQueue(): void {
  while (activeAsyncAstValidations < ASYNC_AST_MAX_CONCURRENCY && queuedAsyncAstValidations.length > 0) {
    const item = queuedAsyncAstValidations.shift()!;
    if (item.timer) clearTimeout(item.timer);
    activeAsyncAstValidations += 1;
    void runPythonAstProcess(item.code).then(item.resolve, item.reject).finally(() => {
      activeAsyncAstValidations -= 1;
      pumpAsyncAstQueue();
    });
  }
}

function runPythonAstAsync(code: string): Promise<PythonAstReport> {
  return new Promise((resolve, reject) => {
    if (activeAsyncAstValidations >= ASYNC_AST_MAX_CONCURRENCY
      && queuedAsyncAstValidations.length >= ASYNC_AST_MAX_QUEUE) {
      reject(new ResearchCodeArtifactError("syntax_engine_failed", "CPython 静态语法验证队列繁忙，请稍后重试"));
      return;
    }
    const item: QueuedAstValidation = { code, resolve, reject, timer: null };
    if (activeAsyncAstValidations >= ASYNC_AST_MAX_CONCURRENCY) {
      item.timer = setTimeout(() => {
        const index = queuedAsyncAstValidations.indexOf(item);
        if (index < 0) return;
        queuedAsyncAstValidations.splice(index, 1);
        reject(new ResearchCodeArtifactError("syntax_engine_failed", "CPython 静态语法验证排队超时"));
      }, ASYNC_AST_QUEUE_TIMEOUT_MS);
      item.timer.unref?.();
    }
    queuedAsyncAstValidations.push(item);
    pumpAsyncAstQueue();
  });
}

function finding(input: Omit<ResearchCodeFinding, "message"> & { message: string }): ResearchCodeFinding {
  return input;
}

function maxRisk(findings: readonly ResearchCodeFinding[]): ResearchCodeRiskLevel {
  const rank: Record<ResearchCodeRiskLevel, number> = { low: 0, moderate: 1, high: 2, critical: 3 };
  return findings.reduce<ResearchCodeRiskLevel>((current, item) => rank[item.severity] > rank[current] ? item.severity : current, "low");
}

function sortUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function sortFindings(values: readonly ResearchCodeFinding[]): ResearchCodeFinding[] {
  const unique = new Map<string, ResearchCodeFinding>();
  for (const item of values) unique.set(`${item.code}\0${item.line ?? -1}\0${item.column ?? -1}\0${item.symbol}`, item);
  return [...unique.values()].sort((left, right) => (left.line ?? Number.MAX_SAFE_INTEGER) - (right.line ?? Number.MAX_SAFE_INTEGER)
    || (left.column ?? Number.MAX_SAFE_INTEGER) - (right.column ?? Number.MAX_SAFE_INTEGER)
    || left.code.localeCompare(right.code)
    || left.symbol.localeCompare(right.symbol));
}

function pythonEngineSupportsTarget(engineVersion: string, targetVersion: string): boolean {
  const engine = engineVersion.split(".").slice(0, 2).map(Number);
  const target = targetVersion.split(".").slice(0, 2).map(Number);
  if (engine.length !== 2 || target.length !== 2 || engine.some((item) => !Number.isInteger(item)) || target.some((item) => !Number.isInteger(item))) {
    return false;
  }
  return engine[0]! > target[0]! || (engine[0] === target[0] && engine[1]! >= target[1]!);
}

const networkPrefixes = ["aiohttp.", "ftplib.", "httpx.", "requests.", "smtplib.", "socket.", "urllib.", "websockets."];
const processPrefixes = ["subprocess.", "multiprocessing.", "os.exec", "os.popen", "os.spawn", "os.system"];
const dynamicNames = new Set(["eval", "exec", "compile", "__import__", "builtins.eval", "builtins.exec", "builtins.compile", "importlib.import_module"]);
const destructiveNames = new Set(["os.remove", "os.unlink", "os.rmdir", "pathlib.Path.unlink", "pathlib.Path.rmdir", "shutil.rmtree"]);
const fileReadNames = new Set(["pathlib.Path.read_text", "pathlib.Path.read_bytes"]);
const fileWriteNames = new Set(["pathlib.Path.write_text", "pathlib.Path.write_bytes", "pathlib.Path.touch"]);
const credentialNames = new Set(["os.getenv", "os.environ.get", "keyring.get_password"]);
const unsafeDeserializationNames = new Set(["pickle.load", "pickle.loads", "marshal.load", "marshal.loads", "yaml.load"]);

function callString(call: PythonCallObservation, index: number): string | undefined {
  return call.stringArgs.find((item) => item.index === index)?.value;
}

function analyzeCalls(report: PythonAstReport): { findings: ResearchCodeFinding[]; inputs: string[]; outputs: string[] } {
  const findings: ResearchCodeFinding[] = [];
  const inputs: string[] = [];
  const outputs: string[] = [];
  for (const call of report.calls) {
    const name = call.name;
    const base = { line: call.line, column: call.column, symbol: name || "<unknown-call>" };
    if (networkPrefixes.some((prefix) => name === prefix.slice(0, -1) || name.startsWith(prefix))) {
      findings.push(finding({ ...base, code: "network_access", category: "network", severity: "high", message: "检测到网络访问；代码文本未获得联网执行授权" }));
    }
    if (processPrefixes.some((prefix) => name === prefix || name.startsWith(prefix))) {
      findings.push(finding({ ...base, code: "process_execution", category: "process", severity: "critical", message: "检测到子进程或系统命令调用" }));
    }
    if (dynamicNames.has(name)) {
      findings.push(finding({ ...base, code: "dynamic_execution", category: "dynamic_execution", severity: "critical", message: "检测到动态代码编译、执行或导入" }));
    }
    if (unsafeDeserializationNames.has(name)) {
      findings.push(finding({ ...base, code: "unsafe_deserialization", category: "unsafe_deserialization", severity: "high", message: "检测到可能执行对象构造逻辑的不安全反序列化" }));
    }
    if (credentialNames.has(name)) {
      const key = callString(call, 0);
      inputs.push(key ? `environment:${key}` : "environment:<dynamic>");
      findings.push(finding({ ...base, code: "credential_or_environment_access", category: "credential_access", severity: "high", message: "检测到环境变量或凭证读取" }));
    }
    if (destructiveNames.has(name)) {
      findings.push(finding({ ...base, code: "destructive_file_operation", category: "file_operation", severity: "high", message: "检测到删除文件或目录的操作" }));
      outputs.push("file:<dynamic>");
    }

    let path: string | undefined;
    if (name === "open" || name === "builtins.open") {
      path = call.receiverString ?? callString(call, 0);
      const mode = callString(call, 1) ?? call.stringKeywords.mode ?? "r";
      if (/[wax+]/.test(mode)) outputs.push(path ? `file:${path}` : "file:<dynamic>");
      if (mode.includes("r") || mode.includes("+")) inputs.push(path ? `file:${path}` : "file:<dynamic>");
      findings.push(finding({ ...base, code: "file_open", category: "file_operation", severity: "moderate", message: "检测到文件打开操作；需核对声明的输入输出" }));
    } else if (fileReadNames.has(name) || name.endsWith(".read_text") || name.endsWith(".read_bytes")) {
      path = call.receiverString ?? callString(call, 0);
      inputs.push(path ? `file:${path}` : "file:<dynamic>");
      findings.push(finding({ ...base, code: "file_read", category: "file_operation", severity: "moderate", message: "检测到文件读取操作" }));
    } else if (fileWriteNames.has(name) || name.endsWith(".write_text") || name.endsWith(".write_bytes") || name.endsWith(".touch")) {
      path = call.receiverString ?? callString(call, 0);
      outputs.push(path ? `file:${path}` : "file:<dynamic>");
      findings.push(finding({ ...base, code: "file_write", category: "file_operation", severity: "moderate", message: "检测到文件写入操作" }));
    }
    if (path && isAbsolutePath(path)) {
      findings.push(finding({ ...base, code: "absolute_path", category: "absolute_path", severity: "high", message: "检测到不可移植的绝对路径" }));
    }
    if (name === "input" || name === "builtins.input" || name.startsWith("sys.stdin.")) inputs.push("stdin");
    if (name === "print" || name === "builtins.print" || name.startsWith("sys.stdout.")) outputs.push("stdout");
  }
  for (const access of report.sensitiveAccesses) {
    inputs.push(access.key ? `environment:${access.key}` : "environment:<dynamic>");
    findings.push(finding({
      code: "credential_or_environment_access",
      category: "credential_access",
      severity: "high",
      line: access.line,
      column: access.column,
      symbol: access.name,
      message: "检测到环境变量或凭证读取"
    }));
  }
  return { findings, inputs: sortUnique(inputs), outputs: sortUnique(outputs) };
}

function declaredIo(artifact: ResearchPythonCodeArtifact): { inputs: string[]; outputs: string[] } {
  return {
    inputs: artifact.inputs.flatMap((item) => {
      if (item.kind === "argument") return [`argument:${item.name}`];
      if (item.kind === "environment") return [`environment:${item.name}`];
      if (item.kind === "file") return [`file:${item.path!}`];
      return ["stdin"];
    }),
    outputs: artifact.outputs.map((item) => item.kind === "return" ? "return" : item.kind === "stdout" ? "stdout" : `file:${item.path!}`)
  };
}

function ioCovered(observed: string, declared: readonly string[]): boolean {
  if (observed.endsWith(":<dynamic>")) return declared.some((item) => item.startsWith(observed.split(":", 1)[0] + ":"));
  return declared.includes(observed);
}

function validateResearchPythonCodeArtifactWithReport(
  value: unknown,
  reportOverride?: PythonAstReport,
  reportError?: ResearchCodeArtifactError
): ResearchPythonCodeValidationResult {
  const artifact = parseArtifact(value);
  const canonical = canonicalArtifact(artifact);
  const artifactHash = sha256(stableJson(canonical));
  let report: PythonAstReport;
  try {
    if (reportError) throw reportError;
    report = reportOverride ?? runPythonAst(artifact.code);
  } catch (error) {
    if (!(error instanceof ResearchCodeArtifactError) || error.code !== "syntax_engine_failed") throw error;
    const provenance = {
      ...canonical.provenance,
      validatorVersion: RESEARCH_PYTHON_CODE_VALIDATOR_VERSION as typeof RESEARCH_PYTHON_CODE_VALIDATOR_VERSION,
      syntaxEngine: "cpython_compile_ast" as const,
      syntaxEngineVersion: null
    };
    const partial = {
      schemaVersion: RESEARCH_PYTHON_CODE_VALIDATION_SCHEMA_VERSION as typeof RESEARCH_PYTHON_CODE_VALIDATION_SCHEMA_VERSION,
      artifactHash,
      status: "failed" as const,
      riskLevel: "high" as const,
      executionPerformed: false as const,
      executableClaimAllowed: false,
      syntax: { engine: "cpython_compile_ast" as const, engineVersion: null, status: "unavailable" as const,
        diagnostics: [{ code: "syntax_engine_unavailable", line: null, column: null, message: error.message }] },
      dependencies: { importedModules: [], declaredImportNames: canonical.dependencies.flatMap((item) => item.importNames).sort(), undeclaredImports: [], unusedDeclarations: [], relativeImports: [] },
      io: { observedInputs: [], observedOutputs: [], undeclaredInputs: [], undeclaredOutputs: [], unobservedRequiredInputs: canonical.inputs.filter((item) => item.required).map((item) => item.name).sort() },
      findings: [] as ResearchCodeFinding[],
      provenance
    };
    return { ...partial, validationHash: sha256(stableJson(partial)) };
  }

  const declaredImports = sortUnique(canonical.dependencies.flatMap((item) => item.importNames));
  const importedModules = sortUnique(report.imports.map((item) => item.module));
  const relativeImports = sortUnique(report.imports.filter((item) => item.relative).map((item) => item.module));
  const importedRoots = sortUnique(report.imports.filter((item) => !item.relative).map((item) => item.root));
  const stdlibRoots = new Set(report.imports.filter((item) => item.stdlib).map((item) => item.root));
  const declaredNormalized = new Set(declaredImports.map(normalizePackageName));
  const undeclaredImports = importedRoots.filter((item) => !stdlibRoots.has(item) && !declaredNormalized.has(normalizePackageName(item)));
  const unusedDeclarations = declaredImports.filter((item) => !importedRoots.some((root) => normalizePackageName(root) === normalizePackageName(item)));
  const findings: ResearchCodeFinding[] = [];
  for (const item of report.imports.filter((entry) => entry.relative)) {
    findings.push(finding({ code: "relative_import", category: "relative_import", severity: "moderate", line: item.line, column: item.column,
      symbol: item.module || ".", message: "相对导入依赖未随单文件 Artifact 固化，复现时需补齐本地模块" }));
  }
  for (const name of undeclaredImports) {
    const location = report.imports.find((item) => item.root === name)!;
    findings.push(finding({ code: "undeclared_dependency", category: "dependency", severity: "high", line: location.line, column: location.column,
      symbol: name, message: "代码导入了未在 dependencies 中声明的第三方模块" }));
  }

  const callAnalysis = analyzeCalls(report);
  findings.push(...callAnalysis.findings);
  const ioDeclarations = declaredIo(canonical);
  const observedInputs = [...callAnalysis.inputs];
  const observedOutputs = [...callAnalysis.outputs];
  const entrypointCallable = canonical.entrypoint.kind === "function" ? canonical.entrypoint.callable : null;
  const selectedFunction = entrypointCallable !== null
    ? report.functions.find((item) => item.name === entrypointCallable)
    : undefined;
  if (canonical.entrypoint.kind === "function") {
    if (!selectedFunction) {
      findings.push(finding({ code: "entrypoint_missing", category: "entrypoint", severity: "high", line: null, column: null,
        symbol: canonical.entrypoint.callable, message: "声明的函数入口在顶层 AST 中不存在" }));
    } else {
      observedInputs.push(...selectedFunction.args.map((name) => `argument:${name}`));
      if (selectedFunction.hasReturnValue) observedOutputs.push("return");
    }
  }
  const canonicalObservedInputs = sortUnique(observedInputs);
  const canonicalObservedOutputs = sortUnique(observedOutputs);
  const undeclaredInputs = canonicalObservedInputs.filter((item) => !ioCovered(item, ioDeclarations.inputs));
  const undeclaredOutputs = canonicalObservedOutputs.filter((item) => !ioCovered(item, ioDeclarations.outputs));
  const unobservedRequiredInputs = canonical.inputs.filter((item) => item.required)
    .filter((item) => !ioCovered(declaredIo({ ...canonical, inputs: [item] }).inputs[0]!, canonicalObservedInputs))
    .map((item) => item.name).sort();
  for (const item of undeclaredInputs) {
    findings.push(finding({ code: "undeclared_input", category: "io", severity: "high", line: null, column: null, symbol: item,
      message: "代码读取了未在 inputs 中声明的输入" }));
  }
  for (const item of undeclaredOutputs) {
    findings.push(finding({ code: "undeclared_output", category: "io", severity: "high", line: null, column: null, symbol: item,
      message: "代码产生了未在 outputs 中声明的输出" }));
  }
  for (const name of unobservedRequiredInputs) {
    findings.push(finding({ code: "required_input_unobserved", category: "io", severity: "moderate", line: null, column: null, symbol: name,
      message: "必需输入已声明，但静态 AST 未观察到对应读取" }));
  }
  for (const item of canonical.inputs.filter((entry) => entry.kind === "file" && isAbsolutePath(entry.path!))) {
    findings.push(finding({ code: "declared_absolute_input_path", category: "absolute_path", severity: "high", line: null, column: null,
      symbol: `input:${item.name}`, message: "输入声明使用绝对路径，不可移植且可能越出未来沙箱" }));
  }
  for (const item of canonical.outputs.filter((entry) => entry.kind === "file" && isAbsolutePath(entry.path!))) {
    findings.push(finding({ code: "declared_absolute_output_path", category: "absolute_path", severity: "high", line: null, column: null,
      symbol: `output:${item.name}`, message: "输出声明使用绝对路径，不可移植且可能越出未来沙箱" }));
  }

  const syntaxDiagnostics = report.ok ? [] : [{
    code: "python_syntax_error",
    line: report.syntaxError?.line ?? null,
    column: report.syntaxError?.column ?? null,
    message: report.syntaxError?.message ?? "Python 语法错误"
  }];
  const targetSupported = pythonEngineSupportsTarget(report.engineVersion, canonical.runtime.pythonVersion);
  if (!targetSupported) {
    syntaxDiagnostics.splice(0, syntaxDiagnostics.length, {
      code: "syntax_engine_target_unsupported",
      line: null,
      column: null,
      message: "当前 CPython 静态引擎低于 Artifact 声明的目标运行时版本"
    });
  }
  const finalFindings = sortFindings(findings);
  const hardFailure = !report.ok || !targetSupported || undeclaredImports.length > 0 || undeclaredInputs.length > 0 || undeclaredOutputs.length > 0
    || unobservedRequiredInputs.length > 0 || finalFindings.some((item) => item.code === "entrypoint_missing")
    || finalFindings.some((item) => item.severity === "high" || item.severity === "critical");
  const riskLevel = maxRisk(finalFindings);
  const status: ResearchPythonCodeValidationResult["status"] = hardFailure
    ? "failed"
    : finalFindings.length > 0 ? "passed_with_warnings" : "passed";
  const provenance = {
    ...canonical.provenance,
    validatorVersion: RESEARCH_PYTHON_CODE_VALIDATOR_VERSION as typeof RESEARCH_PYTHON_CODE_VALIDATOR_VERSION,
    syntaxEngine: "cpython_compile_ast" as const,
    syntaxEngineVersion: report.engineVersion
  };
  const materialized = {
    schemaVersion: RESEARCH_PYTHON_CODE_VALIDATION_SCHEMA_VERSION as typeof RESEARCH_PYTHON_CODE_VALIDATION_SCHEMA_VERSION,
    artifactHash,
    status,
    riskLevel,
    executionPerformed: false as const,
    executableClaimAllowed: false,
    syntax: { engine: "cpython_compile_ast" as const, engineVersion: report.engineVersion,
      status: !targetSupported ? "unavailable" as const : report.ok ? "passed" as const : "failed" as const,
      diagnostics: syntaxDiagnostics },
    dependencies: { importedModules, declaredImportNames: declaredImports, undeclaredImports, unusedDeclarations, relativeImports },
    io: { observedInputs: canonicalObservedInputs, observedOutputs: canonicalObservedOutputs, undeclaredInputs, undeclaredOutputs, unobservedRequiredInputs },
    findings: finalFindings,
    provenance
  };
  return { ...materialized, validationHash: sha256(stableJson(materialized)) };
}

/**
 * Pure synchronous validator retained for deterministic library/unit tests.
 * Production API/store paths must use validateResearchPythonCodeArtifactAsync
 * so CPython startup and AST parsing never block the Node.js event loop.
 */
export function validateResearchPythonCodeArtifact(value: unknown): ResearchPythonCodeValidationResult {
  return validateResearchPythonCodeArtifactWithReport(value);
}

export async function validateResearchPythonCodeArtifactAsync(
  value: unknown
): Promise<ResearchPythonCodeValidationResult> {
  const artifact = parseArtifact(value);
  try {
    const report = await runPythonAstAsync(artifact.code);
    return validateResearchPythonCodeArtifactWithReport(artifact, report);
  } catch (error) {
    if (!(error instanceof ResearchCodeArtifactError) || error.code !== "syntax_engine_failed") throw error;
    return validateResearchPythonCodeArtifactWithReport(artifact, undefined, error);
  }
}
