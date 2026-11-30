import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { desc, eq, inArray } from "drizzle-orm";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { JOURNAL_METADATA_FIELDS, JOURNAL_SOURCE_FIELD_MAPPING } from "../../backend/src/lib/academic-metadata";
import { buildMetadataImportPlan, DEFAULT_QUALITY_RULES, MAX_METADATA_IMPORT_CSV_BYTES, MAX_METADATA_IMPORT_ROWS } from "../../backend/src/lib/metadata-import-quality";
import { parseCsv } from "../../backend/src/lib/csv-parser";
import { buildMetadataImportCorrection } from "../../backend/src/lib/metadata-import-trace";
import { metadataImportCsv } from "../../backend/src/lib/metadata-import-export";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount
} from "./helpers/export-loop";

type Imports = inferRouterOutputs<AppRouter>["metadataImports"];
type Detail = Imports["get"];
type Rules = Detail["rules"];
const PATH = "/admin/metadata-imports";
const viewports = [{ width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 320, height: 740 }];
const contract: Imports["contract"] = {
  defaultRules: DEFAULT_QUALITY_RULES, fieldMapping: JOURNAL_SOURCE_FIELD_MAPPING,
  fields: JOURNAL_METADATA_FIELDS.map((field) => ({ ...field, ...(field.appliesTo ? { appliesTo: [...field.appliesTo] } : { appliesTo: undefined }) })),
  maxRows: MAX_METADATA_IMPORT_ROWS, maxCsvBytes: MAX_METADATA_IMPORT_CSV_BYTES
};
const validCsv = "name,subject,issn,publisher,official_url,source_name,source_url\r\n期刊甲,工学,1234-5679,出版社,https://example.invalid/journal,馆藏目录,https://example.invalid/source\r\n";

test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });
test.describe.configure({ retries: 0 });

async function localOnly(page: Page) {
  await page.context().route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), (route) => route.abort("blockedbyclient"));
}

async function chooseCsv(page: Page, csv: string, name = "journals.csv") {
  await page.getByLabel(/UTF-8 CSV 文件/).setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(csv, "utf8") });
  await expect(page.getByRole("status").filter({ hasText: "已读取：" })).toContainText(name);
}

async function submitCsv(page: Page, csv: string, source: string, correction = false) {
  await chooseCsv(page, csv);
  await page.getByLabel(/批次来源名称/).fill(source);
  const response = page.waitForResponse((item) => procedureNames(item).includes("metadataImports.create"));
  await page.getByRole("button", { name: correction ? "提交修正并重新校验" : "提交校验", exact: true }).click();
  return readExportResponse<Detail>(await response, "metadataImports.create");
}

async function downloaded(page: Page, button: string, testInfo: TestInfo) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: button, exact: true }).click();
  const file = await pending;
  const path = testInfo.outputPath(file.suggestedFilename());
  await file.saveAs(path);
  const content = await readFile(path, "utf8");
  await testInfo.attach(file.suggestedFilename(), { path, contentType: file.suggestedFilename().endsWith(".json") ? "application/json" : "text/csv" });
  return { content, filename: file.suggestedFilename() };
}

async function captureLayout(page: Page, testInfo: TestInfo, name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const geometry = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>(".admin-main")!;
    const controls = [...document.querySelectorAll<HTMLElement>(".metadata-imports button, .metadata-imports input, .metadata-imports h1, .metadata-imports h2, .metadata-imports .mi-notice")]
      .filter((element) => !element.closest(".mi-table-scroll") && element.getClientRects().length > 0);
    return {
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      mainOverflow: main.scrollWidth - main.clientWidth,
      controls: controls.map((element) => {
        const bounds = element.getBoundingClientRect();
        return { text: element.getAttribute("aria-label") ?? element.textContent, left: bounds.left, right: bounds.right };
      })
    };
  });
  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  expect(geometry.mainOverflow).toBeLessThanOrEqual(1);
  for (const control of geometry.controls) {
    expect(control.left, control.text ?? "control").toBeGreaterThanOrEqual(-1);
    expect(control.right, control.text ?? "control").toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  }
  if (page.viewportSize()!.width < 640) {
    const history = page.getByRole("region", { name: "历史批次列表" });
    if (await history.count()) expect(await history.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  }
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  await testInfo.attach(name, { path, contentType: "image/png" });
  await testInfo.attach(`${name}-geometry`, { body: JSON.stringify(geometry, null, 2), contentType: "application/json" });
}

function fixture(id: number, csv = validCsv, sourceName = `来源 ${id}`, rules = DEFAULT_QUALITY_RULES): Detail {
  const plan = buildMetadataImportPlan(csv, rules);
  return {
    id, sourceName, inputHash: createHash("sha256").update(csv).digest("hex"), rules: structuredClone(rules),
    status: plan.errors.length ? "invalid" : "validated", parentBatchId: null,
    createdAt: "2026-09-16T01:02:03.000Z", appliedAt: null, result: null, plan, snapshotStatus: "available"
  };
}

// Every tRPC request is intercepted in this group. No mock response is used by the live group.
async function installMock(page: Page, initial: Detail[] = []) {
  const batches = new Map(initial.map((batch) => [batch.id, structuredClone(batch)]));
  const calls: Array<{ procedure: string; input: Record<string, unknown> | undefined }> = [];
  const failures = new Map<string, { code: string; message: string }>();
  const holds = new Map<string, Promise<void>>();
  let nextId = Math.max(0, ...batches.keys()) + 1;
  await localOnly(page);
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "9001", name: "SW07 fixture", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "mock-session-not-a-credential");
  });
  await page.route("**/trpc/**", async (route) => {
    const request = route.request();
    const names = procedureNames(request);
    const responses = [];
    for (const procedure of names) {
      const input = procedureInput(request, procedure);
      calls.push({ procedure, input });
      const hold = holds.get(procedure);
      if (hold) await hold;
      const fail = failures.get(procedure);
      if (fail) {
        responses.push({ error: { message: fail.message, code: -32600, data: { code: fail.code, httpStatus: 400, path: procedure } } });
        continue;
      }
      let data: unknown;
      try {
        if (procedure === "auth.oauthMe") data = { user: null };
        else if (procedure === "localAuth.currentUser") data = { id: 9001, name: "SW07 fixture", role: "admin" };
        else if (procedure === "metadataImports.contract") data = contract;
        else if (procedure === "metadataImports.list") {
          const pageNumber = Number(input!.page);
          const pageSize = Number(input!.pageSize);
          const items = [...batches.values()].sort((a, b) => b.id - a.id).slice((pageNumber - 1) * pageSize, pageNumber * pageSize)
            .map(({ plan, ...batch }) => ({ ...batch, summary: plan.summary }));
          data = { items, total: batches.size, page: pageNumber, pageSize };
        } else if (procedure === "metadataImports.create") {
          const batch = fixture(nextId++, String(input!.csv), String(input!.sourceName), input!.rules as Rules);
          batch.parentBatchId = input!.parentBatchId === undefined ? null : Number(input!.parentBatchId);
          if (batch.parentBatchId) batch.plan.correction = buildMetadataImportCorrection(batch.parentBatchId,
            batches.get(batch.parentBatchId)?.plan.trace, batch.plan.trace!);
          batches.set(batch.id, batch); data = batch;
        } else if (procedure === "metadataImports.get") {
          data = batches.get(Number(input!.id));
          if (!data) throw new Error("导入批次不存在");
        } else if (procedure === "metadataImports.commit") {
          const batch = batches.get(Number(input!.id))!;
          if (batch.status === "invalid") throw new Error("异常批次不能入库");
          if (batch.status !== "applied") {
            batch.status = "applied"; batch.appliedAt = "2026-09-16T02:03:04.000Z";
            batch.result = { created: batch.plan.records.length, updated: 0, appliedRows: batch.plan.records.length };
          }
          data = batch;
        } else if (procedure === "metadataImports.export") {
          const batch = batches.get(Number(input!.id))!;
          const format = input!.format;
          const exportedAt = "2026-09-16T03:04:05.000Z";
          data = { filename: `journal-import-${batch.id}.${format}`, mimeType: format === "json" ? "application/json" : "text/csv;charset=utf-8",
            content: format === "json" ? JSON.stringify({ ...batch, exportedAt }) : metadataImportCsv(batch, new Date(exportedAt)) };
        } else throw new Error(`Unexpected mock procedure: ${procedure}`);
        responses.push({ result: { data } });
      } catch (error) {
        responses.push({ error: { message: (error as Error).message, code: -32600, data: { code: "BAD_REQUEST", httpStatus: 400, path: procedure } } });
      }
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(new URL(request.url()).searchParams.get("batch") === "1" ? responses : responses[0]) });
  });
  return {
    batches, calls, failures,
    pause(procedure: string) {
      let resume!: () => void;
      holds.set(procedure, new Promise<void>((resolve) => { resume = resolve; }));
      return () => { holds.delete(procedure); resume(); };
    }
  };
}

test.describe("SW07 mock contract", () => {
  test.skip(process.env.E2E_BASE_URL !== EXPORT_BASE_URL, "仅显式指定本地 5190 时运行 mock 浏览器用例");

  for (const viewport of viewports) test(`原值快照、保守修正匹配和旧批次 ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const parent = fixture(1, 'name,subject,issn,description\nA,工学,bad,"first\nsecond"\n\nB,,bad,note\nDup,理学,bad,x\nDup,理学,bad,y');
    const legacy = fixture(2);
    delete legacy.plan.trace;
    legacy.snapshotStatus = "unavailable";
    await installMock(page, [parent, legacy]);
    await page.goto(`${PATH}?batch=1`);
    await page.getByText("原值快照与修正记录", { exact: true }).click();
    await expect(page.getByText("已忽略物理空行：1", { exact: true })).toBeVisible();
    const original = page.getByRole("region", { name: "原始业务字段快照", exact: true });
    await expect(original.getByText("2–3", { exact: true })).toBeVisible();
    await original.getByText("查看原值", { exact: true }).first().click();
    await expect(original).toContainText("first\nsecond");
    await page.getByRole("button", { name: "更正文件并重新校验", exact: true }).click();
    const child = await submitCsv(page, "name,subject,issn,description\nDup,理学,1234-5679,x\nB,工学,1234-5679,note\nA,工学,1234-5679,updated", "修正来源", true);
    expect(child.plan.correction?.rows.map((row) => row.status)).toEqual(["ambiguous", "unmatched", "matched"]);
    await page.reload();
    await page.getByText("原值快照与修正记录", { exact: true }).click();
    const correction = page.getByRole("region", { name: "修正对照", exact: true });
    await expect(correction).toContainText("业务键重复，无法自动匹配");
    await expect(correction).toContainText("无法自动匹配");
    await correction.getByText("查看字段差异", { exact: true }).click();
    await expect(correction).toContainText("1234-5679");
    await expect(correction).toContainText("bad");
    const exported = parseCsv((await downloaded(page, "下载 CSV", testInfo)).content);
    expect(exported[2]?.parent_record).toBe("2");
    expect(JSON.parse(exported[2]!.field_changes!)).toContainEqual({ field: "issn", before: { value: "bad" }, after: { value: "1234-5679" }, comparison: "changed" });
    await captureLayout(page, testInfo, `trace-${viewport.width}`);
    await page.goto(`${PATH}?batch=2`);
    await page.getByText("原值快照与修正记录", { exact: true }).click();
    await expect(page.getByText("此历史批次未保存原值快照。", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "原始业务字段快照", exact: true })).toHaveCount(0);
  });

  for (const viewport of viewports) test(`异常、修正、下载、整批入库和布局 ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const mock = await installMock(page);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(PATH);
    await expect(page.getByText("暂无历史批次。提交首个 CSV 后可在这里查看。", { exact: true })).toBeVisible();
    const template = await downloaded(page, "下载 CSV 模板", testInfo);
    expect(template.filename).toBe("journal-import-template.csv");
    expect(template.content.charCodeAt(0)).toBe(0xFEFF);
    expect(template.content.trim().split(",")).toContain("official_url");
    expect(template.content.trim().split(",")).not.toContain("url");

    const source = "馆藏质量检查-" + "长来源".repeat(30);
    // The default subject list is empty and the rule section remains collapsed.
    const parent = await submitCsv(page, "name,subject,issn\n重复,工学,1234-5679\n重复,工学,1234-5679\n第三行,理学,1234-5678\n有效行,自定义高校学科,1234-5679", source);
    expect(parent.rules.allowedSubjects).toEqual([]);
    expect(parent.plan.summary).toEqual({ inputRows: 4, validRows: 1, invalidRows: 3, duplicateRows: 2 });
    const detail = page.getByRole("region", { name: `批次详情 #${parent.id}`, exact: true });
    await expect(detail.getByRole("button", { name: "入库", exact: true })).toBeDisabled();
    await expect(page.getByRole("region", { name: "校验异常明细" }).locator("tbody tr")).toHaveCount(3);
    await expect(page.getByRole("columnheader", { name: "记录序号（含表头）" }).first()).toBeVisible();
    const original = structuredClone(mock.batches.get(parent.id));
    const json = await downloaded(page, "下载 JSON", testInfo);
    expect(JSON.parse(json.content)).toEqual({ ...parent, exportedAt: expect.any(String) });
    expect(Number.isFinite(Date.parse(JSON.parse(json.content).exportedAt))).toBe(true);
    const csv = await downloaded(page, "下载 CSV", testInfo);
    expect(parseCsv(csv.content)[0]).toMatchObject({ batch_id: String(parent.id), source_name: source, created_at: parent.createdAt, exported_at: expect.any(String) });
    await captureLayout(page, testInfo, `mock-invalid-${viewport.width}`);

    await page.getByRole("button", { name: "更正文件并重新校验", exact: true }).click();
    await expect(page.getByLabel(/批次来源名称/)).toHaveValue(source);
    await expect(page.getByText("尚未读取有效文件", { exact: true })).toBeVisible();
    await page.getByText("规则配置", { exact: true }).click();
    await expect(page.getByLabel("强制安全 HTTPS 链接（固定）")).toBeDisabled();
    await expect(page.getByLabel("期刊名称（固定）")).toBeChecked();
    await expect(page.getByLabel("学科（固定）")).toBeDisabled();
    await page.getByLabel("名称最大长度", { exact: true }).fill("80");
    await page.getByLabel("出版机构", { exact: true }).check();
    await page.getByLabel("自定义学科", { exact: true }).fill("高校自主学科");
    await page.getByRole("button", { name: "添加学科", exact: true }).click();
    await page.getByLabel("工学", { exact: true }).check();
    const child = await submitCsv(page, validCsv, source, true);
    expect(child.parentBatchId).toBe(parent.id);
    expect(child.rules).toMatchObject({ maxNameLength: 80, requireHttps: true, requiredFields: ["name", "subject", "publisher"], allowedSubjects: ["高校自主学科", "工学"] });
    expect(mock.batches.get(parent.id)).toEqual(original);
    await expect(page).toHaveURL(`${PATH}?batch=${child.id}`);
    await page.getByRole("button", { name: "入库", exact: true }).click();
    const resume = mock.pause("metadataImports.commit");
    const pending = page.waitForResponse((response) => procedureNames(response).includes("metadataImports.commit"));
    await page.getByRole("button", { name: "确认入库", exact: true }).click();
    await expect(page.getByRole("button", { name: "正在入库…", exact: true })).toBeDisabled();
    resume(); await pending;
    await expect(page.getByRole("region", { name: "入库结果" })).toContainText("入库完成");
    expect(mock.batches.get(child.id)?.result).toEqual({ created: 1, updated: 0, appliedRows: 1 });
    await expect(page.getByRole("button", { name: "入库", exact: true })).toBeDisabled();
    await page.reload();
    await expect(page.getByRole("region", { name: "入库结果" })).toContainText("入库完成");
    await expect(page.getByText(/默认设为已发布（published）/)).toBeVisible();
    await captureLayout(page, testInfo, `mock-applied-${viewport.width}`);
    expect(mock.calls.filter((call) => call.procedure === "metadataImports.commit")).toHaveLength(1);
    expect(mock.calls.some((call) => call.procedure === "metadataImports.apply")).toBe(false);
    expect(pageErrors).toEqual([]);
  });

  test("空态、加载、错误恢复和服务端历史分页", async ({ page }) => {
    const mock = await installMock(page, Array.from({ length: 12 }, (_, index) => fixture(index + 1)));
    const release = mock.pause("metadataImports.contract");
    mock.failures.set("metadataImports.list", { code: "INTERNAL_SERVER_ERROR", message: "hidden internal error" });
    await page.goto(PATH);
    await expect(page.getByText("正在加载校验规则…", { exact: true })).toBeVisible();
    mock.failures.set("metadataImports.contract", { code: "INTERNAL_SERVER_ERROR", message: "hidden internal error" });
    release();
    await expect(page.getByRole("alert").filter({ hasText: "校验规则加载失败" })).toBeVisible();
    mock.failures.delete("metadataImports.contract");
    await page.getByRole("alert").filter({ hasText: "校验规则加载失败" }).getByRole("button", { name: "重试" }).click();
    await expect(page.getByRole("button", { name: "提交校验", exact: true })).toBeEnabled();
    mock.failures.delete("metadataImports.list");
    await page.getByRole("alert").filter({ hasText: "历史批次加载失败" }).getByRole("button", { name: "重试" }).click();
    await expect(page.getByRole("region", { name: "历史批次列表" }).locator("tbody tr")).toHaveCount(10);
    expect(mock.calls.filter((call) => call.procedure === "metadataImports.get")).toHaveLength(0);
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(page.getByRole("region", { name: "历史批次列表" }).locator("tbody tr")).toHaveCount(2);
    expect(mock.calls.filter((call) => call.procedure === "metadataImports.list").at(-1)?.input).toEqual({ page: 2, pageSize: 10 });
    mock.failures.set("metadataImports.get", { code: "NOT_FOUND", message: "导入批次不存在" });
    await page.getByRole("button", { name: "查看批次 1", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("未找到该批次");
    mock.failures.delete("metadataImports.get");
    await page.getByRole("alert").getByRole("button", { name: "重试" }).click();
    await expect(page.getByRole("button", { name: "入库", exact: true })).toBeEnabled();
  });

  test("UTF-8、大小、规则边界、严格CSV和入库冲突反馈", async ({ page }) => {
    const mock = await installMock(page);
    await page.goto(PATH);
    await page.getByRole("button", { name: "提交校验", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("请选择有效的 UTF-8 CSV 文件");
    await page.getByLabel(/UTF-8 CSV 文件/).setInputFiles({ name: "gbk.csv", mimeType: "text/csv", buffer: Buffer.from([0xff, 0xfe, 0x61]) });
    await expect(page.getByRole("alert")).toContainText("不是有效 UTF-8");
    await page.getByLabel(/UTF-8 CSV 文件/).setInputFiles({ name: "big.csv", mimeType: "text/csv", buffer: Buffer.alloc(MAX_METADATA_IMPORT_CSV_BYTES + 1, 65) });
    await expect(page.getByRole("alert")).toContainText("文件超过");
    expect(mock.calls.some((call) => call.procedure === "metadataImports.create")).toBe(false);
    await chooseCsv(page, validCsv);
    await page.getByLabel(/批次来源名称/).fill("验证边界");
    await page.getByText("规则配置", { exact: true }).click();
    await page.getByLabel("名称最大长度", { exact: true }).fill("161");
    await page.getByRole("button", { name: "提交校验", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("1 到 160");
    expect(mock.calls.some((call) => call.procedure === "metadataImports.create")).toBe(false);
    await page.getByLabel("名称最大长度", { exact: true }).fill("160");
    for (const csv of ["name,subject,unknown\n期刊,工学,x", "name,subject\n期刊,工学,extra", `name,subject\n${"期刊,工学\n".repeat(201)}`]) {
      await chooseCsv(page, csv);
      const response = page.waitForResponse((item) => procedureNames(item).includes("metadataImports.create"));
      await page.getByRole("button", { name: "提交校验", exact: true }).click(); await response;
      await expect(page.getByRole("alert")).toBeVisible();
      expect(mock.batches.size).toBe(0);
    }
    await page.getByLabel("校验 ISSN 格式与校验位").uncheck();
    const batch = await submitCsv(page, validCsv.replace("1234-5679", "legacy-issn"), "业务冲突");
    expect(batch.rules.validateIssn).toBe(false);
    mock.failures.set("metadataImports.export", { code: "INTERNAL_SERVER_ERROR", message: "hidden" });
    await page.getByRole("button", { name: "下载 JSON", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("下载失败");
    mock.failures.set("metadataImports.commit", { code: "CONFLICT", message: "第 2 行业务键被非期刊对象占用，请核对后重试" });
    await page.getByRole("button", { name: "入库", exact: true }).click();
    await page.getByRole("button", { name: "确认入库", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "业务键被非期刊" })).toBeVisible();
    expect(mock.batches.get(batch.id)?.status).toBe("validated");
    expect(mock.batches.get(batch.id)?.result).toBeNull();
    await expect(page.getByRole("region", { name: "入库结果" })).toHaveCount(0);
  });
});

async function browserCommit(page: Page, id: number) {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, id }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${origin}/trpc/metadataImports.commit`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
      body: JSON.stringify({ id })
    });
    const body = await response.json();
    return { status: response.status, data: body.result?.data as Detail | undefined, code: body.error?.data?.code };
  }, { origin: EXPORT_API_ORIGIN, id });
}

test.describe("SW07 real API and isolated DB", () => {
  test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
  for (const viewport of viewports) test(`真实校验、父子批次、整批入库、状态保持 ${viewport.width}px`, async ({ page, browser }, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    await localOnly(page);
    const database = await openExportDatabase();
    const { db, schema: { metadataImportBatches, subjectDatabases } } = database;
    const marker = `e2e-sw07-${randomUUID()}`;
    const existingName = `${marker}-existing`;
    const newName = `${marker}-new`;
    const conflictName = `${marker}-conflict`;
    const rollbackName = `${marker}-rollback`;
    const names = [existingName, newName, conflictName, rollbackName];
    let accounts: ExportAccount[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    try {
      accounts = await createExportAccounts(database, marker);
      await db.insert(subjectDatabases).values({ name: existingName, subject: "工学", databaseType: "journal", status: "draft", publisher: "原出版机构", description: "保留缺省列" });
      await loginExportAccount(page, accounts[0]!);
      await page.goto(PATH);
      const header = "name,subject,issn,publisher,official_url,metadata_source_name,metadata_source_url\n";
      const existingRow = `${existingName},工学,1234-5679,更新出版机构,https://example.invalid/existing,${marker},https://example.invalid/source\n`;
      const newRow = `${newName},工学,1234-5679,新出版机构,https://example.invalid/new,${marker},https://example.invalid/source\n`;
      const parent = await submitCsv(page, header + existingRow + newRow.replace("https://example.invalid/new", "http://example.invalid/new"), marker);
      expect(parent).toMatchObject({ status: "invalid", parentBatchId: null, result: null, plan: { summary: { inputRows: 2, validRows: 1, invalidRows: 1 } } });
      expect(parent.plan.trace?.rows[1]?.values.official_url?.value).toBe("http://example.invalid/new");
      await page.getByText("原值快照与修正记录", { exact: true }).click();
      const original = page.getByRole("region", { name: "原始业务字段快照", exact: true });
      await original.getByText("查看原值", { exact: true }).nth(1).click();
      await expect(original).toContainText("http://example.invalid/new");
      await expect(page.getByRole("button", { name: "入库", exact: true })).toBeDisabled();
      const before = await db.select().from(subjectDatabases).where(inArray(subjectDatabases.name, names));
      expect(await browserCommit(page, parent.id)).toMatchObject({ status: 409, code: "CONFLICT" });
      expect(await db.select().from(subjectDatabases).where(inArray(subjectDatabases.name, names))).toEqual(before);
      const parentSnapshot = exportSuccess(await browserExportQuery<Detail>(page, "metadataImports.get", { id: parent.id }));
      const parentDownload = await downloaded(page, "下载 JSON", testInfo);
      expect(JSON.parse(parentDownload.content)).toEqual({ ...parentSnapshot, exportedAt: expect.any(String) });
      expect(Number.isFinite(Date.parse(JSON.parse(parentDownload.content).exportedAt))).toBe(true);
      await captureLayout(page, testInfo, `real-invalid-${viewport.width}`);

      await page.getByRole("button", { name: "更正文件并重新校验", exact: true }).click();
      const child = await submitCsv(page, header + newRow + existingRow, marker, true);
      expect(child).toMatchObject({ status: "validated", parentBatchId: parent.id, result: null });
      expect(child.plan.correction?.rows.map((row) => [row.line, row.parentLine, row.status])).toEqual([[2, 3, "matched"], [3, 2, "matched"]]);
      expect(child.plan.correction?.rows[0]?.changes).toEqual([{ field: "official_url", before: { value: "http://example.invalid/new" }, after: { value: "https://example.invalid/new" }, comparison: "changed" }]);
      expect(child.id).not.toBe(parent.id);
      await expect(page).toHaveURL(`${PATH}?batch=${child.id}`);
      await page.getByRole("button", { name: "入库", exact: true }).click();
      const pending = page.waitForResponse((response) => procedureNames(response).includes("metadataImports.commit"));
      await page.getByRole("button", { name: "确认入库", exact: true }).click();
      const applied = await readExportResponse<Detail>(await pending, "metadataImports.commit");
      expect(applied).toMatchObject({ status: "applied", result: { created: 1, updated: 1, appliedRows: 2 } });
      expect(applied.appliedAt).toBeTruthy();
      await expect(page.getByRole("region", { name: "入库结果" })).toContainText("入库完成");
      const records = await db.select().from(subjectDatabases).where(inArray(subjectDatabases.name, names));
      expect(records).toHaveLength(2);
      expect(records.find((row) => row.name === existingName)).toMatchObject({ status: "draft", publisher: "更新出版机构", description: "保留缺省列" });
      expect(records.find((row) => row.name === newName)).toMatchObject({ status: "published", metadataSourceName: marker });
      expect(exportSuccess(await browserExportQuery<Detail>(page, "metadataImports.get", { id: parent.id }))).toEqual(parentSnapshot);
      expect(await browserCommit(page, child.id)).toMatchObject({ status: 200, data: applied });
      expect(await db.select().from(subjectDatabases).where(inArray(subjectDatabases.name, names))).toEqual(records);
      const csvDownload = await downloaded(page, "下载 CSV", testInfo);
      const csvRows = parseCsv(csvDownload.content);
      expect(csvRows).toHaveLength(2);
      for (const row of csvRows) expect(row).toMatchObject({ batch_id: String(child.id), source_name: marker, parent_batch_id: String(parent.id), status: "applied", input_rows: "2", valid_rows: "2", invalid_rows: "0" });
      expect(csvRows.every((row) => row.created_at && row.applied_at && Number.isFinite(Date.parse(row.exported_at!)))).toBe(true);
      const appliedDownload = await downloaded(page, "下载 JSON", testInfo);
      expect(JSON.parse(appliedDownload.content)).toEqual({ ...applied, exportedAt: expect.any(String) });
      expect(Number.isFinite(Date.parse(JSON.parse(appliedDownload.content).exportedAt))).toBe(true);
      await page.reload();
      await expect(page.getByRole("region", { name: "入库结果" })).toContainText("入库完成");
      await page.getByText("原值快照与修正记录", { exact: true }).click();
      const correction = page.getByRole("region", { name: "修正对照", exact: true });
      await correction.getByText("查看字段差异", { exact: true }).click();
      await expect(correction).toContainText("http://example.invalid/new");
      await expect(correction).toContainText("https://example.invalid/new");
      expect(csvRows[0]?.parent_record).toBe("3");
      expect(JSON.parse(csvRows[0]!.field_changes!)).toEqual(child.plan.correction?.rows[0]?.changes);
      await expect(page.getByRole("button", { name: "入库", exact: true })).toBeDisabled();
      const history = exportSuccess(await browserExportQuery<Imports["list"]>(page, "metadataImports.list", { page: 1, pageSize: 20 }));
      for (const batch of history.items) { expect(batch).toHaveProperty("summary"); expect(batch).not.toHaveProperty("plan"); }
      await captureLayout(page, testInfo, `real-applied-${viewport.width}`);

      const searchResponse = page.waitForResponse((response) => procedureNames(response).includes("resources.unifiedSearch"));
      await page.goto(`/resources?${new URLSearchParams({ scope: "all", keyword: marker, subject: "工学", type: "全部类型" })}`);
      const publicSearch = await readExportResponse<{ items: Array<{ id: number; title: string; sourceKind: string }>; total: number }>(await searchResponse, "resources.unifiedSearch");
      expect(publicSearch.total).toBe(1);
      expect(publicSearch.items[0]).toMatchObject({ title: newName, sourceKind: "catalog" });
      await expect(page.locator(".resource-card")).toHaveCount(1);
      await expect(page.locator(".resource-card")).toContainText(newName);
      await expect(page.locator(".resource-card")).not.toContainText(existingName);
      await page.goto(`${PATH}?batch=${child.id}`);
      await expect(page.getByRole("region", { name: "入库结果" })).toContainText("入库完成");

      if (viewport.width === 1280) {
        await db.insert(subjectDatabases).values({ name: conflictName, subject: "工学", databaseType: "database", status: "draft" });
        await page.getByRole("button", { name: "新建批次", exact: true }).click();
        const conflict = await submitCsv(page, `name,subject\n${rollbackName},工学\n${conflictName},工学`, `${marker}-conflict`);
        const catalogBefore = await db.select().from(subjectDatabases).where(inArray(subjectDatabases.name, names));
        await page.getByRole("button", { name: "入库", exact: true }).click();
        await page.getByRole("button", { name: "确认入库", exact: true }).click();
        await expect(page.getByRole("alert").filter({ hasText: "业务键" })).toBeVisible();
        expect(await db.select().from(subjectDatabases).where(inArray(subjectDatabases.name, names))).toEqual(catalogBefore);
        expect(exportSuccess(await browserExportQuery<Detail>(page, "metadataImports.get", { id: conflict.id }))).toEqual(conflict);
      }
      const userContext = await browser.newContext({ baseURL: EXPORT_BASE_URL, serviceWorkers: "block" });
      try {
        const userPage = await userContext.newPage();
        await localOnly(userPage);
        await loginExportAccount(userPage, accounts[1]!);
        expect((await browserExportQuery(userPage, "metadataImports.get", { id: child.id })).error?.code).toBe("FORBIDDEN");
        expect(await browserCommit(userPage, child.id)).toMatchObject({ status: 403, code: "FORBIDDEN" });
      } finally { await userContext.close(); }
      expect(pageErrors).toEqual([]);
      await testInfo.attach("SW07-reconciliation", { body: JSON.stringify({ viewport, parent: parentSnapshot, child: applied, records: records.map(({ id, name, subject, status }) => ({ id, name, subject, status })), csvRows }, null, 2), contentType: "application/json" });
    } finally {
      try {
        await page.close();
        const accountIds = accounts.map((account) => account.id);
        if (accountIds.length) {
          // Children always have larger IDs. Delete only this run's batches, child first.
          const batches = await db.select({ id: metadataImportBatches.id }).from(metadataImportBatches)
            .where(inArray(metadataImportBatches.createdBy, accountIds)).orderBy(desc(metadataImportBatches.id));
          for (const batch of batches) await db.delete(metadataImportBatches).where(eq(metadataImportBatches.id, batch.id));
          expect(await db.select({ id: metadataImportBatches.id }).from(metadataImportBatches).where(inArray(metadataImportBatches.createdBy, accountIds))).toEqual([]);
        }
        await db.delete(subjectDatabases).where(inArray(subjectDatabases.name, names));
        expect(await db.select({ id: subjectDatabases.id }).from(subjectDatabases).where(inArray(subjectDatabases.name, names))).toEqual([]);
        await removeExportAccounts(database, accounts);
      } finally { await database.pool.end(); }
    }
  });
});
