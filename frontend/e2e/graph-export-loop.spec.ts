import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { and, asc, count, desc, eq, inArray, or } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason, exportViewports,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, procedureNames, procedureInput, readExportResponse
} from "./helpers/export-loop.js";

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, trace: "off", video: "off" });

for (const viewport of exportViewports) {
test(`real public graph downloads match persisted client declarations ${viewport.width}px`, async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const database = await openExportDatabase();
  const { db, pool, schema } = database;
  const { graphBuilds, graphNodes, graphEdges, resources, auditLogs } = schema;
  const marker = `gx-${randomUUID().slice(0, 12)}`;
  const contexts: BrowserContext[] = [];
  const errors: string[] = [];
  const blocked: string[] = [];
  const evidence: Record<string, unknown>[] = [];
  const accounts: Awaited<ReturnType<typeof createExportAccounts>> = [];
  let fixture: { version: number; original: { id: number; version: number }[]; resourceIds: number[] } | undefined;
  const lock = await pool.getConnection();
  let ownsLock = false;

  async function pageFor() {
    const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] },
      serviceWorkers: "block", viewport, locale: "zh-CN", isMobile: viewport.width === 390, hasTouch: viewport.width === 390 });
    contexts.push(context);
    await context.route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
      blocked.push(new URL(route.request().url()).origin); await route.abort();
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    return page;
  }

  async function checkDownload(page: Page, label: string, actorId: number | null, role: string) {
    const pending = page.waitForEvent("download");
    const response = page.waitForResponse((reply) => procedureNames(reply).includes("graph.declareExport"));
    await page.getByRole("button", { name: label, exact: true }).click();
    const reply = await response;
    expect(await readExportResponse(reply, "graph.declareExport")).toEqual({ recorded: true,
      semantics: "client_export_intent", contentVerified: false, graphVersion: fixture!.version });
    const declaration = procedureInput(reply.request(), "graph.declareExport")!;
    const artifact = await pending;
    const artifactPath = testInfo.outputPath(`${role}-${artifact.suggestedFilename()}`);
    await artifact.saveAs(artifactPath);
    await testInfo.attach(`${role}-${label}`, { path: artifactPath, contentType: declaration.format === "json" ? "application/json" : "text/csv" });
    const bytes = await readFile(artifactPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(declaration.sha256).toBe(sha256);
    expect(declaration.digestUnavailable).toBe(false);
    expect(declaration.graphVersion).toBe(fixture!.version);
    if (declaration.format === "json") {
      const data = JSON.parse(bytes.toString());
      expect(data.graphVersion).toBe(fixture!.version);
      if (declaration.kind === "visible-subgraph") {
        expect(declaration.nodeCount).toBe(data.nodes.length);
        expect(declaration.edgeCount).toBe(data.edges.length);
        expect(data.nodes).toHaveLength(19);
      } else expect(declaration.evidenceCount).toBe(data.evidence.length);
    } else {
      const rows = parseCsv(bytes.toString());
      expect(rows.every((row) => Number(row.graph_version) === fixture!.version)).toBe(true);
      expect(rows.length).toBe(declaration.kind === "visible-relations" ? declaration.edgeCount : declaration.evidenceCount);
    }
    const records = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "graph.export.client_declared"),
      eq(auditLogs.targetId, String(fixture!.version))));
    const record = records.find((row) => row.actorId === actorId && (row.afterValue as Record<string, unknown>)?.sha256 === sha256);
    expect(record).toBeDefined();
    expect(record).toMatchObject({ actorId, actorRole: role, outcome: "success" });
    expect(record!.afterValue).toEqual({ ...declaration, semantics: "client_export_intent", verification: "version_and_count_bounds_only" });
    expect(JSON.stringify(record!.afterValue)).not.toContain("GraphExport");
    expect(JSON.stringify(record!.afterValue)).not.toContain(marker);
    evidence.push({ role, filename: artifact.suggestedFilename(), sha256, declaration, persisted: record!.afterValue,
      actorRole: record!.actorRole, actorMatchesExpected: record!.actorId === actorId, outcome: record!.outcome });
  }

  async function capture(page: Page, name: string) {
    await page.evaluate(async () => { await document.fonts.ready; window.scrollTo({ top: 0, left: 0, behavior: "instant" }); });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    const geometry = await page.evaluate(() => {
      const bounds = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      };
      return { viewport: { width: innerWidth, height: innerHeight }, pageWidth: document.documentElement.scrollWidth,
        canvas: bounds(".graph-svg"), workspace: bounds(".graph-portability-panel"),
        visibleNodes: document.querySelectorAll(".graph-node").length,
        downloads: Array.from(document.querySelectorAll<HTMLButtonElement>(".graph-export-group button")).map((button) => ({ label: button.textContent, disabled: button.disabled })) };
    });
    expect(geometry.pageWidth).toBeLessThanOrEqual(viewport.width + 1);
    expect(geometry.canvas!.width).toBeGreaterThan(0);
    const screenshot = testInfo.outputPath(`${name}.png`);
    await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled" });
    await testInfo.attach(name, { path: screenshot, contentType: "image/png" });
    const geometryPath = testInfo.outputPath(`${name}-geometry.json`);
    await writeFile(geometryPath, JSON.stringify(geometry, null, 2));
    await testInfo.attach(`${name}-geometry`, { path: geometryPath, contentType: "application/json" });
  }

  try {
    const [rows] = await lock.query("SELECT GET_LOCK('e2e_runtime_export_graph', 0) AS acquired");
    ownsLock = (rows as Array<{ acquired: number }>)[0]?.acquired === 1;
    expect(ownsLock).toBe(true);
    accounts.push(...await createExportAccounts(database, marker));
    fixture = await db.transaction(async (tx) => {
      const original = await tx.select({ id: graphBuilds.id, version: graphBuilds.version }).from(graphBuilds)
        .where(eq(graphBuilds.status, "active")).orderBy(asc(graphBuilds.id)).for("update");
      const [last] = await tx.select({ version: graphBuilds.version }).from(graphBuilds).orderBy(desc(graphBuilds.version)).limit(1).for("update");
      const version = (last?.version ?? 0) + 1;
      const resourceIds: number[] = [];
      for (let index = 0; index < 18; index++) {
        const [row] = await tx.insert(resources).values({ title: `GraphExport ${marker} ${index}`, subject: marker, resourceType: "paper", status: "published" });
        resourceIds.push(Number(row.insertId));
      }
      await tx.insert(graphBuilds).values([
        { version, status: "building", nodeCount: 19, edgeCount: 36, stats: { fixture: marker } },
        { version: version + 1, status: "building", nodeCount: 1, edgeCount: 0, stats: { fixture: marker } }
      ]);
      const [parent] = await tx.insert(graphNodes).values({ graphVersion: version, nodeType: "subject", entityId: marker, label: marker, subject: marker, degree: 18 });
      for (const [index, id] of resourceIds.entries()) {
        const [child] = await tx.insert(graphNodes).values({ graphVersion: version, nodeType: "resource", entityId: String(id),
          label: `GraphExport ${marker} ${index}`, normalizedLabel: `graphexport ${marker} ${index}`, subject: marker, degree: 1 });
        await tx.insert(graphEdges).values([
          { graphVersion: version, srcId: Number(child.insertId), dstId: Number(parent.insertId), edgeType: "belongs_to", directed: 1, evidenceId: `resources:${id}:subject` },
          { graphVersion: version, srcId: Number(parent.insertId), dstId: Number(child.insertId), edgeType: "belongs_to", directed: 0, evidenceId: `resources:${id}:subject` }
        ]);
      }
      await tx.insert(graphNodes).values({ graphVersion: version + 1, nodeType: "subject", entityId: marker, label: "Replacement", subject: marker });
      if (original.length) await tx.update(graphBuilds).set({ status: "retired" }).where(inArray(graphBuilds.id, original.map((row) => row.id)));
      await tx.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, version));
      return { version, original, resourceIds };
    });

    const anonymous = await pageFor();
    await anonymous.goto(`/graph?subject=${marker}`);
    // Production reads cache active versions for ten seconds; wait for expiry before testing the page.
    await expect.poll(async () => (await browserExportQuery<{ version: number }>(anonymous, "graph.overview")).data?.version,
      { timeout: 15_000, intervals: [250, 1000] }).toBe(fixture.version);
    for (const account of [null, accounts.find((item) => item.role === "user")!]) {
      const page = account ? await pageFor() : anonymous;
      if (account) await loginExportAccount(page, account);
      await page.goto(`/graph?subject=${marker}`);
      await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeEnabled();
      const expansion = page.waitForResponse((reply) => procedureNames(reply).includes("graph.expandCluster"));
      await page.locator(".graph-cluster").first().click();
      expect(await readExportResponse(await expansion, "graph.expandCluster")).toMatchObject({ version: fixture.version, remaining: 0 });
      await expect(page.locator(".graph-node")).toHaveCount(19);
      await checkDownload(page, "导出子图 JSON", account?.id ?? null, account?.role ?? "anonymous");
      await checkDownload(page, "导出关系 CSV", account?.id ?? null, account?.role ?? "anonymous");
      await page.getByPlaceholder(/哲学领域/).fill("GraphExport");
      await page.getByRole("button", { name: "检索证据", exact: true }).click();
      await checkDownload(page, "导出证据 JSON", account?.id ?? null, account?.role ?? "anonymous");
      await checkDownload(page, "导出证据 CSV", account?.id ?? null, account?.role ?? "anonymous");
      await capture(page, `graph-${account?.role ?? "anonymous"}`);
    }

    // The cached page still contains the old version; the real audit endpoint must refuse it.
    await db.transaction(async (tx) => {
      await tx.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.version, fixture!.version));
      await tx.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, fixture!.version + 1));
    });
    const downloads: string[] = [];
    anonymous.on("download", (item) => downloads.push(item.suggestedFilename()));
    await anonymous.getByRole("button", { name: "导出子图 JSON", exact: true }).click();
    await expect(anonymous.getByRole("alert")).toContainText("图谱版本已变化");
    expect(downloads).toEqual([]);
    const stale = await browserExportQuery(anonymous, "graph.expandCluster", { graphVersion: fixture.version, parentType: "subject", parentId: marker, nodeType: "resource" });
    expect(stale.status).toBe(409);
    expect(stale.error?.code).toBe("CONFLICT");
    const failures = await db.select().from(auditLogs).where(and(eq(auditLogs.targetId, String(fixture.version)), eq(auditLogs.action, "graph.export.client_declared"), eq(auditLogs.outcome, "failure")));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ actorId: null, actorRole: "anonymous", reason: "CONFLICT" });
    expect(errors).toEqual([]);
    expect(blocked).toEqual([]);
    await capture(anonymous, "graph-retired-version");
    const evidencePath = testInfo.outputPath("graph-client-declaration-evidence.json");
    await writeFile(evidencePath, JSON.stringify({ viewport, evidence, staleCode: stale.error?.code, blocked, errors }, null, 2));
    await testInfo.attach("graph-client-declaration-evidence", { path: evidencePath, contentType: "application/json" });
  } finally {
    try {
      await Promise.all(contexts.map((context) => context.close()));
      if (fixture) {
        const owned = fixture;
        await db.transaction(async (tx) => {
          const versions = [owned.version, owned.version + 1];
          await tx.delete(graphEdges).where(inArray(graphEdges.graphVersion, versions));
          await tx.delete(graphNodes).where(inArray(graphNodes.graphVersion, versions));
          await tx.delete(graphBuilds).where(inArray(graphBuilds.version, versions));
          await tx.delete(resources).where(inArray(resources.id, owned.resourceIds));
          await tx.delete(auditLogs).where(and(eq(auditLogs.action, "graph.export.client_declared"), or(...versions.map((version) => eq(auditLogs.targetId, String(version))))));
          if (owned.original.length) await tx.update(graphBuilds).set({ status: "active" }).where(inArray(graphBuilds.id, owned.original.map((row) => row.id)));
        });
        expect(await db.select({ id: graphBuilds.id, version: graphBuilds.version }).from(graphBuilds).where(eq(graphBuilds.status, "active")).orderBy(asc(graphBuilds.id))).toEqual(owned.original);
        expect(await db.select().from(resources).where(inArray(resources.id, owned.resourceIds))).toEqual([]);
      }
      await removeExportAccounts(database, accounts);
      if (fixture) {
        const versions = [fixture.version, fixture.version + 1];
        const remaining = {
          graphBuilds: (await db.select({ value: count() }).from(graphBuilds).where(inArray(graphBuilds.version, versions)))[0]!.value,
          graphNodes: (await db.select({ value: count() }).from(graphNodes).where(inArray(graphNodes.graphVersion, versions)))[0]!.value,
          graphEdges: (await db.select({ value: count() }).from(graphEdges).where(inArray(graphEdges.graphVersion, versions)))[0]!.value,
          resources: (await db.select({ value: count() }).from(resources).where(inArray(resources.id, fixture.resourceIds)))[0]!.value,
          auditLogs: (await db.select({ value: count() }).from(auditLogs).where(and(eq(auditLogs.action, "graph.export.client_declared"), inArray(auditLogs.targetId, versions.map(String)))))[0]!.value,
          users: (await db.select({ value: count() }).from(schema.users).where(inArray(schema.users.id, accounts.map((account) => account.id))))[0]!.value
        };
        expect(Object.values(remaining).map(Number)).toEqual([0, 0, 0, 0, 0, 0]);
        const cleanupPath = testInfo.outputPath("fixture-cleanup.json");
        await writeFile(cleanupPath, JSON.stringify({ remaining, activeVersionsRestored: fixture.original.map((row) => row.version) }, null, 2));
        await testInfo.attach("fixture-cleanup", { path: cleanupPath, contentType: "application/json" });
      }
    } finally {
      try { if (ownsLock) await lock.query("SELECT RELEASE_LOCK('e2e_runtime_export_graph')"); }
      finally { lock.release(); await pool.end(); }
    }
  }
});
}
