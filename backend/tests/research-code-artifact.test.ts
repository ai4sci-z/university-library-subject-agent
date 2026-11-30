import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  RESEARCH_PYTHON_CODE_ARTIFACT_SCHEMA_VERSION,
  RESEARCH_PYTHON_CODE_API_VERSION,
  RESEARCH_PYTHON_MANUAL_AUTHOR_ALIAS,
  ResearchCodeArtifactError,
  canonicalizeManualResearchPythonCodeArtifact,
  researchPythonCodeArtifactInputSchema,
  researchPythonCodeArtifactSchema,
  validateResearchPythonCodeArtifact,
  validateResearchPythonCodeArtifactAsync
} from "../src/lib/research-code-artifact.js";

function artifact(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: RESEARCH_PYTHON_CODE_ARTIFACT_SCHEMA_VERSION,
    language: "python",
    code: "import json\nraw = input()\nprint(json.dumps({'length': len(raw)}, ensure_ascii=False))\n",
    entrypoint: { kind: "script", file: "main.py" },
    runtime: { implementation: "cpython", pythonVersion: "3.8", runCommand: ["python3", "main.py"] },
    dependencies: [],
    inputs: [{ name: "payload", kind: "stdin", dataType: "UTF-8 JSON string", required: true, description: "待分析的 JSON 文本", example: "{}" }],
    outputs: [{ name: "summary", kind: "stdout", dataType: "JSON", description: "长度统计结果" }],
    seed: { mode: "not_applicable", rationale: "算法不使用随机数" },
    assumptions: ["输入是可由 Python 字符串承载的 UTF-8 文本"],
    provenance: {
      modelAlias: "deepseek-v4-flash",
      promptVersion: "research-code-python-v1",
      toolVersion: "python-static-v1",
      sourceRevisionIds: ["revision-b", "revision-a"],
      generationRequestHash: "a".repeat(64)
    },
    ...overrides
  };
}

function manualArtifact(overrides: Record<string, unknown> = {}) {
  const { provenance: _provenance, ...input } = artifact(overrides);
  return input;
}

test("严格 DTO 拒绝未知字段、shell 控制符和未固定依赖", () => {
  assert.equal(researchPythonCodeArtifactSchema.safeParse({ ...artifact(), hidden: true }).success, false);
  assert.equal(researchPythonCodeArtifactSchema.safeParse(artifact({
    runtime: { implementation: "cpython", pythonVersion: "3.11", runCommand: ["python3", "main.py", "; rm -rf data"] }
  })).success, false);
  assert.equal(researchPythonCodeArtifactSchema.safeParse(artifact({
    dependencies: [{ name: "numpy", versionConstraint: "*", importNames: ["numpy"] }]
  })).success, false);
});

test("无危险操作的标准库脚本通过静态语法、依赖和 I/O 契约，但从不声称执行过", () => {
  const result = validateResearchPythonCodeArtifact(artifact());
  assert.equal(result.status, "passed");
  assert.equal(result.syntax.status, "passed");
  assert.deepEqual(result.dependencies.undeclaredImports, []);
  assert.deepEqual(result.io.undeclaredInputs, []);
  assert.deepEqual(result.io.undeclaredOutputs, []);
  assert.equal(result.executionPerformed, false);
  assert.equal(result.executableClaimAllowed, false);
  assert.match(result.artifactHash, /^[0-9a-f]{64}$/);
  assert.match(result.validationHash, /^[0-9a-f]{64}$/);
});

test("人工 API 输入拒绝 provenance，并由服务端铸造固定来源与请求 hash", () => {
  assert.equal(researchPythonCodeArtifactInputSchema.safeParse(manualArtifact()).success, true);
  assert.equal(researchPythonCodeArtifactInputSchema.safeParse(artifact()).success, false);
  const first = canonicalizeManualResearchPythonCodeArtifact(manualArtifact());
  const second = canonicalizeManualResearchPythonCodeArtifact(manualArtifact());
  assert.equal(first.provenance.modelAlias, RESEARCH_PYTHON_MANUAL_AUTHOR_ALIAS);
  assert.equal(first.provenance.promptVersion, "manual-user-input.v1");
  assert.equal(first.provenance.toolVersion, RESEARCH_PYTHON_CODE_API_VERSION);
  assert.deepEqual(first.provenance.sourceRevisionIds, []);
  assert.match(first.provenance.generationRequestHash, /^[0-9a-f]{64}$/);
  assert.equal(first.provenance.generationRequestHash, second.provenance.generationRequestHash);
  const reorderedInput = manualArtifact({
    dependencies: [
      { name: "pandas", versionConstraint: "==2.3.1", importNames: ["pandas"] },
      { name: "numpy", versionConstraint: "==2.3.2", importNames: ["numpy"] }
    ],
    assumptions: ["第二项", "第一项"]
  });
  const reversedInput = {
    ...reorderedInput,
    dependencies: [...reorderedInput.dependencies].reverse(),
    assumptions: [...reorderedInput.assumptions].reverse()
  };
  assert.equal(
    canonicalizeManualResearchPythonCodeArtifact(reorderedInput).provenance.generationRequestHash,
    canonicalizeManualResearchPythonCodeArtifact(reversedInput).provenance.generationRequestHash
  );
  assert.notEqual(first.provenance.generationRequestHash,
    canonicalizeManualResearchPythonCodeArtifact(manualArtifact({ code: "print('changed')\n" })).provenance.generationRequestHash);
});

test("异步生产验证与同步纯函数结论一致且不会用 spawnSync 阻塞事件循环", async () => {
  const value = canonicalizeManualResearchPythonCodeArtifact(manualArtifact());
  let eventLoopProgressed = false;
  const validation = validateResearchPythonCodeArtifactAsync(value);
  await new Promise<void>((resolve) => setImmediate(() => { eventLoopProgressed = true; resolve(); }));
  const asyncResult = await validation;
  const syncResult = validateResearchPythonCodeArtifact(value);
  assert.equal(eventLoopProgressed, true);
  assert.deepEqual(asyncResult, syncResult);
});

test("异步静态验证器限制全局并发与队列，过载请求 fail-closed", async () => {
  const value = canonicalizeManualResearchPythonCodeArtifact(manualArtifact());
  const results = await Promise.all(Array.from({ length: 35 }, () => validateResearchPythonCodeArtifactAsync(value)));
  assert.ok(results.some((item) => item.syntax.status === "passed"));
  const overloaded = results.filter((item) => item.syntax.status === "unavailable");
  assert.ok(overloaded.length >= 1, "2 个执行槽与 32 个排队槽之外的请求必须被有界拒绝");
  assert.ok(overloaded.every((item) => item.status === "failed" && item.executionPerformed === false
    && item.executableClaimAllowed === false));
});

test("相同语义的声明顺序得到稳定 artifact/validation hash 和 findings", () => {
  const withDependencies = artifact({
    code: "import numpy\nimport pandas\nprint(numpy.__version__, pandas.__version__)\n",
    dependencies: [
      { name: "pandas", versionConstraint: "==2.3.1", importNames: ["pandas"] },
      { name: "numpy", versionConstraint: "==2.3.2", importNames: ["numpy"] }
    ],
    inputs: [],
    assumptions: ["只打印依赖版本", "不读取研究数据"]
  });
  const reordered = {
    ...withDependencies,
    dependencies: [...withDependencies.dependencies].reverse(),
    assumptions: [...withDependencies.assumptions].reverse(),
    provenance: { ...withDependencies.provenance, sourceRevisionIds: [...withDependencies.provenance.sourceRevisionIds].reverse() }
  };
  const first = validateResearchPythonCodeArtifact(withDependencies);
  const second = validateResearchPythonCodeArtifact(reordered);
  assert.equal(first.artifactHash, second.artifactHash);
  assert.equal(first.validationHash, second.validationHash);
  assert.deepEqual(first.findings, second.findings);
});

test("CPython compile/AST 等价静态检查返回可定位语法错误", () => {
  const result = validateResearchPythonCodeArtifact(artifact({ code: "def broken(:\n    return 1\n", inputs: [], outputs: [{ name: "value", kind: "return", dataType: "int", description: "错误样例" }] }));
  assert.equal(result.status, "failed");
  assert.equal(result.syntax.status, "failed");
  assert.equal(result.syntax.diagnostics[0]?.code, "python_syntax_error");
  assert.equal(result.syntax.diagnostics[0]?.line, 1);
  assert.equal(result.executableClaimAllowed, false);
});

test("动态执行注入仅被解析和阻断，绝不运行用户代码", () => {
  const sentinel = join(tmpdir(), `research-code-artifact-never-execute-${process.pid}`);
  assert.equal(existsSync(sentinel), false);
  const code = `__import__("os").system(${JSON.stringify(`touch ${sentinel}`)})\n`;
  const result = validateResearchPythonCodeArtifact(artifact({ code, inputs: [], outputs: [{ name: "none", kind: "stdout", dataType: "none", description: "无有效输出" }] }));
  assert.equal(existsSync(sentinel), false);
  assert.equal(result.status, "failed");
  assert.equal(result.riskLevel, "critical");
  assert.ok(result.findings.some((item) => item.category === "dynamic_execution"));
  assert.equal(result.executionPerformed, false);
});

test("网络、进程、危险删除和不安全反序列化均 hard-fail", () => {
  const cases = [
    { code: "import requests\nrequests.get('https://example.invalid')\n", deps: [{ name: "requests", versionConstraint: "==2.32.4", importNames: ["requests"] }], category: "network" },
    { code: "import subprocess\nsubprocess.run(['echo', 'x'])\n", deps: [], category: "process" },
    { code: "import shutil\nshutil.rmtree('output')\n", deps: [], category: "file_operation" },
    { code: "import pickle\npickle.loads(b'x')\n", deps: [], category: "unsafe_deserialization" }
  ] as const;
  for (const item of cases) {
    const result = validateResearchPythonCodeArtifact(artifact({ code: item.code, dependencies: item.deps, inputs: [], outputs: [{ name: "none", kind: "stdout", dataType: "none", description: "危险样例" }] }));
    assert.equal(result.status, "failed", item.category);
    assert.ok(result.findings.some((finding) => finding.category === item.category), item.category);
    assert.equal(result.executableClaimAllowed, false);
  }
});

test("os.environ 下标读取会识别为凭证/I-O，不能通过声明掩盖高风险", () => {
  const result = validateResearchPythonCodeArtifact(artifact({
    code: "import os\nprint(os.environ['API_TOKEN'])\n",
    inputs: [{ name: "API_TOKEN", kind: "environment", dataType: "secret", required: true, description: "外部访问令牌" }],
    outputs: [{ name: "debug", kind: "stdout", dataType: "text", description: "调试输出" }]
  }));
  assert.equal(result.status, "failed");
  assert.deepEqual(result.io.observedInputs, ["environment:API_TOKEN"]);
  assert.ok(result.findings.some((item) => item.category === "credential_access"));
});

test("Path receiver 中的绝对路径不会漏检", () => {
  const result = validateResearchPythonCodeArtifact(artifact({
    code: "from pathlib import Path\nPath('/tmp/result.txt').write_text('x', encoding='utf-8')\n",
    inputs: [],
    outputs: [{ name: "result", kind: "file", path: "/tmp/result.txt", dataType: "text/plain", description: "结果文件" }]
  }));
  assert.equal(result.status, "failed");
  assert.ok(result.findings.some((item) => item.code === "absolute_path"));
  assert.ok(result.findings.some((item) => item.code === "declared_absolute_output_path"));
});

test("已声明相对文件 I/O 可静态对齐，但文件操作仍明确提示人工复核", () => {
  const result = validateResearchPythonCodeArtifact(artifact({
    code: "from pathlib import Path\ntext = Path('input.txt').read_text(encoding='utf-8')\nPath('result.txt').write_text(text.upper(), encoding='utf-8')\n",
    inputs: [{ name: "source", kind: "file", path: "input.txt", dataType: "text/plain", required: true, description: "输入文本" }],
    outputs: [{ name: "result", kind: "file", path: "result.txt", dataType: "text/plain", description: "大写结果" }]
  }));
  assert.equal(result.status, "passed_with_warnings");
  assert.deepEqual(result.io.undeclaredInputs, []);
  assert.deepEqual(result.io.undeclaredOutputs, []);
  assert.equal(result.riskLevel, "moderate");
});

test("相对导入被记录为未固化本地依赖", () => {
  const result = validateResearchPythonCodeArtifact(artifact({ code: "from .helpers import normalize\nprint(normalize('x'))\n", inputs: [] }));
  assert.equal(result.status, "passed_with_warnings");
  assert.deepEqual(result.dependencies.relativeImports, [".helpers"]);
  assert.ok(result.findings.some((item) => item.category === "relative_import"));
});

test("函数入口、参数和 return 必须与 I/O 声明对齐", () => {
  const result = validateResearchPythonCodeArtifact(artifact({
    code: "def analyze(records):\n    return len(records)\n",
    entrypoint: { kind: "function", file: "analysis.py", callable: "analyze" },
    runtime: { implementation: "cpython", pythonVersion: "3.8", runCommand: ["python3", "analysis.py"] },
    inputs: [{ name: "records", kind: "argument", dataType: "list[str]", required: true, description: "记录列表" }],
    outputs: [{ name: "count", kind: "return", dataType: "int", description: "记录数" }]
  }));
  assert.equal(result.status, "passed");
  assert.deepEqual(result.io.observedInputs, ["argument:records"]);
  assert.deepEqual(result.io.observedOutputs, ["return"]);

  const missing = validateResearchPythonCodeArtifact(artifact({
    code: "def other(records):\n    return len(records)\n",
    entrypoint: { kind: "function", file: "analysis.py", callable: "analyze" },
    runtime: { implementation: "cpython", pythonVersion: "3.8", runCommand: ["python3", "analysis.py"] },
    inputs: [{ name: "records", kind: "argument", dataType: "list[str]", required: true, description: "记录列表" }],
    outputs: [{ name: "count", kind: "return", dataType: "int", description: "记录数" }]
  }));
  assert.equal(missing.status, "failed");
  assert.ok(missing.findings.some((item) => item.code === "entrypoint_missing"));
});

test("超长、NUL、非 UTF-8 编码声明和孤立代理项 fail-closed", () => {
  const cases: Array<{ value: unknown; code: ResearchCodeArtifactError["code"] }> = [
    { value: artifact({ code: "x".repeat(200_001) }), code: "code_too_large" },
    { value: artifact({ code: "print('x')\0" }), code: "invalid_encoding" },
    { value: artifact({ code: "# -*- coding: latin-1 -*-\nprint('x')\n" }), code: "invalid_encoding" },
    { value: artifact({ code: "print('\\ud800')\n".replace("\\ud800", "\ud800") }), code: "invalid_encoding" }
  ];
  for (const item of cases) {
    assert.throws(
      () => validateResearchPythonCodeArtifact(item.value),
      (error: unknown) => error instanceof ResearchCodeArtifactError && error.code === item.code
    );
  }
});

test("较旧静态引擎不得为较新目标 runtime 报绿", () => {
  const result = validateResearchPythonCodeArtifact(artifact({
    runtime: { implementation: "cpython", pythonVersion: "3.19", runCommand: ["python3", "main.py"] }
  }));
  assert.equal(result.status, "failed");
  assert.equal(result.syntax.status, "unavailable");
  assert.equal(result.syntax.diagnostics[0]?.code, "syntax_engine_target_unsupported");
});
