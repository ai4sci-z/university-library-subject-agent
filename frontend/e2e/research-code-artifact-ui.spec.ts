import { expect, test, type Page, type Route } from "@playwright/test";

const NOW = "2026-08-10T12:00:00.000Z";
const ARTIFACT_ID = "11111111-1111-4111-8111-111111111111";
const REVISION_1 = "22222222-2222-4222-8222-222222222222";
const REVISION_2 = "33333333-3333-4333-8333-333333333333";
const REVISION_3 = "44444444-4444-4444-8444-444444444444";

function procedureInput(route: Route, index: number): Record<string, unknown> {
  try {
    const request = route.request();
    const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    let value: unknown = parsed[String(index)] ?? parsed;
    for (let depth = 0; depth < 3; depth += 1) {
      if (!value || typeof value !== "object" || !("json" in value)) break;
      value = (value as { json?: unknown }).json;
    }
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

function codeItem(input: { revision: string; revisionNo: number; version: number; code: string; title?: string }) {
  const artifact = {
    schemaVersion: "research-python-code-artifact.v1", language: "python", code: input.code,
    entrypoint: { kind: "function", file: "main.py", callable: "summarize" },
    runtime: { implementation: "cpython", pythonVersion: "3.11", runCommand: ["python3", "main.py"] },
    dependencies: [], inputs: [], outputs: [{ name: "result", kind: "return", dataType: "JSON-compatible value", description: "研究结果" }],
    seed: { mode: "not_applicable", rationale: "无随机过程" }, assumptions: ["不读取外部数据"],
    provenance: { modelAlias: "manual-user-authored", promptVersion: "manual-user-input.v1", toolVersion: "research-code-api.v1", sourceRevisionIds: [], generationRequestHash: "a".repeat(64) }
  };
  return {
    publicId: ARTIFACT_ID, projectId: 10, title: input.title ?? "研究分析脚本", language: "python", status: "active", version: input.version,
    currentRevision: {
      publicId: input.revision, revisionNo: input.revisionNo, artifact,
      validation: {
        schemaVersion: "research-python-code-validation.v1", artifactHash: "b".repeat(64), validationHash: "c".repeat(64),
        status: "passed_with_warnings", riskLevel: "moderate", executionPerformed: false, executableClaimAllowed: false,
        syntax: { engine: "cpython_compile_ast", engineVersion: "3.11", status: "passed", diagnostics: [] },
        dependencies: { importedModules: [], declaredImportNames: [], undeclaredImports: [], unusedDeclarations: [], relativeImports: ["helpers"] },
        io: { observedInputs: [], observedOutputs: ["return"], undeclaredInputs: [], undeclaredOutputs: [], unobservedRequiredInputs: [] },
        findings: [{ code: "relative_import", category: "relative_import", severity: "moderate", line: 1, column: 0, symbol: ".helpers", message: "相对导入依赖未随单文件 Artifact 固化" }],
        provenance: { ...artifact.provenance, validatorVersion: "cpython-static-contract.v1", syntaxEngine: "cpython_compile_ast", syntaxEngineVersion: "3.11" }
      },
      artifactHash: "b".repeat(64), validationHash: "c".repeat(64), riskLevel: "moderate", validationStatus: "passed_with_warnings",
      executionPerformed: false, executableClaimAllowed: false,
      provenance: { artifactSchemaVersion: "research-python-code-artifact.v1", validationSchemaVersion: "research-python-code-validation.v1", validatorVersion: "cpython-static-contract.v1", modelAlias: "manual-user-authored", promptVersion: "manual-user-input.v1", toolVersion: "research-code-api.v1" },
      changeSummary: input.revisionNo === 1 ? null : "更新返回字段", createdAt: NOW
    }, createdAt: NOW, updatedAt: NOW
  };
}

async function installApi(page: Page, role: "owner" | "viewer", withArtifact = false) {
  let item = withArtifact ? codeItem({ revision: REVISION_1, revisionNo: 1, version: 1, code: "def summarize():\n    return {'status': 'ready'}\n" }) : null;
  let staleRejected = false;
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900101", name: "代码测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "code-ui-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1] ?? "").split(",");
    const results: Array<{ result?: { data: unknown }; error?: { message: string; code: number; data: Record<string, unknown> } }> = [];
    for (let index = 0; index < procedures.length; index += 1) {
      const procedure = procedures[index]!;
      const input = procedureInput(route, index);
      let data: unknown = null;
      if (procedure === "auth.oauthMe") data = { user: null };
      else if (procedure === "localAuth.currentUser") data = { id: 900101, name: "代码测试用户", role: "user" };
      else if (procedure === "researchProjects.byId") data = { id: 10, title: "代码 Artifact 项目", description: "前端契约验收", status: "active", role, version: 1 };
      else if (procedure === "researchSources.list" || procedure === "researchCorpora.list" || procedure === "researchManuscripts.list"
        || procedure === "researchCodeArtifacts.list") data = { items: procedure === "researchCodeArtifacts.list" && item ? [item] : [] };
      else if (procedure === "researchCodeArtifacts.create") {
        expect(input.projectId).toBe(10);
        const payload = input.artifact as Record<string, unknown>;
        expect(payload.language).toBe("python");
        expect(payload).not.toHaveProperty("provenance");
        expect(payload).not.toHaveProperty("executionPerformed");
        expect(payload).not.toHaveProperty("executableClaimAllowed");
        item = codeItem({ revision: REVISION_1, revisionNo: 1, version: 1, code: String(payload.code), title: String(input.title) });
        data = { item, idempotent: false };
      } else if (procedure === "researchCodeArtifacts.createRevision") {
        expect(input.artifactPublicId).toBe(ARTIFACT_ID);
        expect(input.expectedCurrentRevisionPublicId).toBe(item?.currentRevision.publicId);
        expect(input).not.toHaveProperty("expectedVersion");
        const payload = input.artifact as Record<string, unknown>;
        expect(payload).not.toHaveProperty("provenance");
        expect(payload).not.toHaveProperty("executionPerformed");
        if (String(payload.code).includes("STALE")) {
          staleRejected = true;
          item = codeItem({ revision: REVISION_3, revisionNo: 3, version: 3, code: "def summarize():\n    return {'status': 'remote'}\n" });
          results.push({ error: { message: "代码产物已变化，请刷新后重试", code: -32009, data: { code: "CONFLICT", httpStatus: 409, path: procedure } } });
          continue;
        }
        item = codeItem({ revision: REVISION_2, revisionNo: 2, version: 2, code: String(payload.code) });
        data = { item, idempotent: false };
      }
      results.push({ result: { data } });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
  return { staleRejected: () => staleRejected };
}

test("mock UI 创建、精确 CAS 修订、静态报告与 stale 拒绝均不冒充执行", async ({ page }) => {
  const state = await installApi(page, "owner");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "Python 代码文本产物" });
  await expect(panel).toContainText("未执行 · 不可声称可运行");
  await panel.getByRole("button", { name: "静态验证并创建产物" }).click();
  await expect(panel.getByRole("status")).toContainText("首个不可变修订");
  await expect(panel.getByRole("button", { name: /研究分析脚本/ })).toContainText("v1 · artifact v1");
  const report = panel.getByRole("region", { name: "当前静态验证报告" });
  await expect(report).toContainText("需人工复核");
  await expect(report).toContainText("相对导入依赖未随单文件 Artifact 固化");
  await expect(report).toContainText("executionPerformed=false · executableClaimAllowed=false");

  await panel.getByLabel("Python 代码").fill("def summarize():\n    return {'status': 'revised'}\n");
  await panel.getByLabel("修订说明").fill("更新返回字段");
  await panel.getByRole("button", { name: "静态验证并保存新修订" }).click();
  await expect(panel.getByRole("status")).toContainText("不可变修订 v2");
  await expect(panel).toContainText("artifact v2 · revision 33333333-3333-4333-8333-333333333333");

  await panel.getByLabel("Python 代码").fill("# STALE\ndef summarize():\n    return {'status': 'stale'}\n");
  await panel.getByRole("button", { name: "静态验证并保存新修订" }).click();
  await expect(panel.getByRole("alert")).toContainText("当前代码修订已被其他会话更新");
  expect(state.staleRejected()).toBe(true);
  await expect(panel.getByRole("button", { name: /研究分析脚本/ })).toContainText("v2 · artifact v2");
  await expect(panel).not.toContainText("v3 · artifact v3");
  await panel.getByRole("button", { name: "刷新最新 revision" }).click();
  await expect(panel.getByRole("button", { name: /研究分析脚本/ })).toContainText("v3 · artifact v3");
  await expect(panel.getByLabel("Python 代码")).toHaveValue(/remote/);
});

test("mock UI reviewer/viewer 只读且仍可核验静态 provenance", async ({ page }) => {
  await installApi(page, "viewer", true);
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "Python 代码文本产物" });
  await expect(panel.getByText("只读角色")).toBeVisible();
  await expect(panel.getByRole("button", { name: "新建代码产物" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "静态验证并保存新修订" })).toBeDisabled();
  await expect(panel.getByLabel("Python 代码")).toBeDisabled();
  await expect(panel.getByRole("region", { name: "当前静态验证报告" })).toContainText("manual-user-authored");
  await expect(panel).toContainText("未执行 · 不可声称可运行");
});
