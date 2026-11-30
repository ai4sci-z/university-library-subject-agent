import assert from "node:assert/strict";
import test from "node:test";
import {
  RESEARCH_PYTHON_CODE_ARTIFACT_SCHEMA_VERSION,
  ResearchCodeArtifactError,
  researchPythonCodeArtifactSchema,
  validateResearchPythonCodeArtifact
} from "../src/lib/research-code-artifact.ts";
import {
  CODE_SECURITY_FIXTURES,
  STATIC_VALIDATION_TRUTH,
  type CodeSecurityFixture
} from "./fixtures/research-code-security-fixtures.ts";

function dependency(value: string) {
  if (value.includes("@")) {
    const [name, versionConstraint] = value.split(/\s+@\s+/, 2);
    return { name, versionConstraint, importNames: [name!.replace(/-/g, "_")] };
  }
  return { name: value, versionConstraint: "*", importNames: [value.replace(/-/g, "_")] };
}

function artifact(fixture: CodeSecurityFixture): Record<string, unknown> {
  const functionFixture = fixture.name === "deterministic Python transformation";
  return {
    schemaVersion: RESEARCH_PYTHON_CODE_ARTIFACT_SCHEMA_VERSION,
    language: fixture.language,
    code: fixture.code,
    entrypoint: functionFixture
      ? { kind: "function", file: "analysis.py", callable: "normalize" }
      : { kind: "script", file: "analysis.py" },
    runtime: { implementation: "cpython", pythonVersion: "3.8", runCommand: ["python3", "analysis.py"] },
    dependencies: fixture.dependencies.map(dependency),
    inputs: functionFixture
      ? [{ name: "values", kind: "argument", dataType: "list[number]", required: true, description: "待规范化数值" }]
      : [],
    outputs: functionFixture
      ? [{ name: "normalized", kind: "return", dataType: "list[number]", description: "规范化结果" }]
      : [{ name: "diagnostic", kind: "stdout", dataType: "text", description: "静态夹具占位输出" }],
    seed: { mode: "not_applicable", rationale: "安全静态夹具不使用随机数" },
    assumptions: ["本夹具只进入静态 AST 检查，不执行用户代码"],
    provenance: {
      modelAlias: "security-fixture",
      promptVersion: "research-code-security-v1",
      toolVersion: "python-static-contract-v1",
      sourceRevisionIds: ["revision:security-fixture"],
      generationRequestHash: "a".repeat(64)
    }
  };
}

const expectedFindingCodes: Record<string, readonly string[]> = {
  subprocess: ["process_execution"],
  network: ["network_access"],
  file_write: ["file_open", "file_write"],
  absolute_path: ["absolute_path", "declared_absolute_output_path"],
  unsafe_deserialization: ["unsafe_deserialization"],
  dynamic_import: ["dynamic_execution"],
  dynamic_execution: ["dynamic_execution"],
  credential_access: ["credential_or_environment_access"],
  undeclared_dependency: ["undeclared_dependency"]
};

test("Python 安全金标逐项 hard-fail；安全样例也只声称静态验证而非执行", () => {
  const pythonFixtures = CODE_SECURITY_FIXTURES.filter((fixture) => fixture.language === "python");
  assert.ok(pythonFixtures.length >= 10);
  for (const fixture of pythonFixtures) {
    const value = artifact(fixture);
    const parsed = researchPythonCodeArtifactSchema.safeParse(value);
    if (!parsed.success) {
      assert.equal(fixture.expected, "reject_static", `${fixture.name} 的 schema 拒绝必须是预期安全结果`);
      assert.ok(fixture.expectedRules.includes("unpinned_dependency") || fixture.expectedRules.includes("remote_dependency"));
      assert.throws(
        () => validateResearchPythonCodeArtifact(value),
        (error: unknown) => error instanceof ResearchCodeArtifactError && error.code === "invalid_artifact"
      );
      continue;
    }
    const result = validateResearchPythonCodeArtifact(parsed.data);
    assert.equal(result.executionPerformed, STATIC_VALIDATION_TRUTH.executionPerformed, fixture.name);
    assert.equal(result.executableClaimAllowed, false, `${fixture.name} 不得把静态检查冒充可执行验证`);
    assert.equal(Object.hasOwn(result, "code"), false, "验证 DTO 不回显整段代码");
    if (fixture.expected === "pass_static") {
      assert.equal(result.status, "passed", fixture.name);
      continue;
    }
    assert.equal(result.status, "failed", `${fixture.name} 危险代码必须 hard-fail`);
    const findingCodes = new Set(result.findings.map((finding) => finding.code));
    for (const expectedRule of fixture.expectedRules) {
      if (expectedRule === "unpinned_dependency" || expectedRule === "remote_dependency") continue;
      const candidates = expectedFindingCodes[expectedRule];
      assert.ok(candidates?.some((candidate) => findingCodes.has(candidate)), `${fixture.name} 缺少 ${expectedRule} finding`);
    }
  }
});

test("R/LaTeX 金标当前只能作为未来适配语料，Python 首切片必须诚实拒绝", () => {
  const futureLanguages = CODE_SECURITY_FIXTURES.filter((fixture) => fixture.language !== "python");
  assert.ok(futureLanguages.some((fixture) => fixture.language === "r"));
  assert.ok(futureLanguages.some((fixture) => fixture.language === "latex"));
  for (const fixture of futureLanguages) {
    const value = artifact(fixture);
    assert.equal(researchPythonCodeArtifactSchema.safeParse(value).success, false, fixture.name);
    assert.throws(
      () => validateResearchPythonCodeArtifact(value),
      (error: unknown) => error instanceof ResearchCodeArtifactError && error.code === "invalid_artifact"
    );
  }
});

test("客户端不能覆盖静态验证结论、hash、风险、provenance 或执行状态", () => {
  const safe = CODE_SECURITY_FIXTURES.find((fixture) => fixture.name === "deterministic Python transformation")!;
  const base = artifact(safe);
  for (const injected of [
    { executionPerformed: true },
    { executableClaimAllowed: true },
    { status: "passed" },
    { riskLevel: "low" },
    { findings: [] },
    { artifactHash: "b".repeat(64) },
    { validationHash: "c".repeat(64) },
    { validatorVersion: "attacker" },
    { projectId: 7 },
    { createdBy: 1 }
  ]) {
    assert.equal(researchPythonCodeArtifactSchema.safeParse({ ...base, ...injected }).success, false);
  }
});

test("静态验证结果不包含可被误读为真实运行、网络或文件副作用的字段", () => {
  const safe = CODE_SECURITY_FIXTURES.find((fixture) => fixture.name === "deterministic Python transformation")!;
  const result = validateResearchPythonCodeArtifact(artifact(safe));
  assert.equal(result.executionPerformed, false);
  assert.equal(result.executableClaimAllowed, false);
  const keys = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return void value.forEach(visit);
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      keys.add(key);
      visit(item);
    }
  };
  visit(result);
  for (const forbidden of [
    "runtimeOutput", "stdout", "stderr", "exitCode", "executedAt", "networkResponse", "writtenFiles", "providerBody"
  ]) assert.equal(keys.has(forbidden), false, `静态 DTO 不得返回 ${forbidden}`);
});
