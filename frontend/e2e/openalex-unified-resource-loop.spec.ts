import { expect, test, type Page, type Response, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
  buildOpenAcademicSnapshot,
  OPEN_ACADEMIC_SUBJECTS,
  type OpenAcademicSnapshot
} from "../../backend/src/lib/open-academic.js";
import { mapOpenAcademicWorkToResource } from "../../backend/src/lib/open-academic-resource-import.js";

const DEDICATED_E2E_BASE_URL = "http://127.0.0.1:5190";
const DEDICATED_E2E_API_ORIGIN = "http://127.0.0.1:8790";
const E2E_BASE_URL = process.env.E2E_BASE_URL ?? DEDICATED_E2E_BASE_URL;

function isDedicatedTestDatabase(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "mysql:" && url.hostname === "127.0.0.1" && url.port === "3307"
      && url.pathname === "/subject_agent_test" && url.username === "subject_agent";
  } catch {
    return false;
  }
}

// This write test is opt-in. A normal/public Playwright run must never seed a database.
test.skip(
  !isDedicatedTestDatabase(process.env.DATABASE_URL) || E2E_BASE_URL !== DEDICATED_E2E_BASE_URL,
  "仅在显式配置的本机 3307 测试库和专用 5190 前端上运行"
);
test.use({ baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

type TrpcEnvelope<T> = { result?: { data: T }; error?: unknown };

function procedureNames(response: Response): string[] {
  const pathname = new URL(response.url()).pathname;
  return pathname.startsWith("/trpc/") ? decodeURIComponent(pathname.slice("/trpc/".length)).split(",") : [];
}

async function readTrpcData<T>(response: Response, procedure: string): Promise<T> {
  expect(new URL(response.url()).origin).toBe(DEDICATED_E2E_API_ORIGIN);
  expect(response.status()).toBe(200);
  const index = procedureNames(response).indexOf(procedure);
  expect(index).toBeGreaterThanOrEqual(0);
  const body = await response.json();
  const envelope: TrpcEnvelope<T> | undefined = Array.isArray(body) ? body[index] : body;
  expect(envelope?.error, `${procedure} must succeed inside its HTTP batch`).toBeUndefined();
  if (!envelope?.result) throw new Error(`Missing ${procedure} result in tRPC response`);
  return envelope.result.data;
}

async function capturePage(page: Page, testInfo: TestInfo, filename: string, name: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator(".page-banner .container")).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  const path = testInfo.outputPath(filename);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

function fixturePayload(): { meta: { count: number; next_cursor: string }; results: Record<string, unknown>[] } {
  const fixturePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../backend/tests/fixtures/openalex-works-page.json");
  return JSON.parse(readFileSync(fixturePath, "utf8")) as { meta: { count: number; next_cursor: string }; results: Record<string, unknown>[] };
}

function buildFixtureSnapshot(payload: { meta: { count: number; next_cursor: string }; results: Record<string, unknown>[] }): OpenAcademicSnapshot {
  return buildOpenAcademicSnapshot({
    config: OPEN_ACADEMIC_SUBJECTS[0]!,
    cursor: "*",
    perPage: 100,
    requestUrl: "https://api.openalex.org/works?api_key=REDACTED",
    authentication: "api_key",
    payload,
    fetchedAt: new Date().toISOString()
  });
}

let databaseClient: typeof import("../../backend/src/db/client.js") | undefined;
test.afterAll(async () => {
  await databaseClient?.pool.end();
});

for (const mode of [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "mobile", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
]) {
  test.describe(mode.name, () => {
    test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });

    test("OpenAlex导入资源经真实统一检索打开详情并展示来源", async ({ page, context, baseURL }, testInfo) => {
      test.setTimeout(60_000);
      expect(baseURL).toBe(DEDICATED_E2E_BASE_URL);
      expect(isDedicatedTestDatabase(process.env.DATABASE_URL)).toBe(true);

      databaseClient ??= await import("../../backend/src/db/client.js");
      const { db } = databaseClient;
      const { resources } = await import("../../backend/src/db/schema.js");
      const { and, eq } = await import("drizzle-orm");
      const uuid = randomUUID();
      const marker = `e2e-openalex-${uuid}`;
      const uniqueProviderRecordId = `https://openalex.org/W${BigInt(`0x${uuid.replaceAll("-", "")}`)}`;
      const fixtureIdentity = and(eq(resources.externalProvider, "OpenAlex"), eq(resources.externalRecordId, uniqueProviderRecordId));
      let importRoot: string | undefined;
      let importAttempted = false;

      try {
        const { runOpenAcademicResourceImport } = await import("../../backend/scripts/open-academic-import.js");
        const sourceRecord = fixturePayload().results.find((record) => record.primary_location);
        if (!sourceRecord) throw new Error("Missing OpenAlex fixture with publication source");
        const importedSnapshot = buildFixtureSnapshot({
          meta: { count: 1, next_cursor: "" },
          results: [{
            ...sourceRecord,
            id: uniqueProviderRecordId,
            display_name: `${marker} paper`,
            title: `${marker} paper`,
            ids: { ...(sourceRecord.ids as Record<string, unknown> | undefined), openalex: uniqueProviderRecordId }
          }]
        });
        const mapped = mapOpenAcademicWorkToResource(importedSnapshot.records[0]!, importedSnapshot, importedSnapshot.query.subject);
        if (!mapped.candidate) throw new Error("The OpenAlex fixture did not map to a resource candidate");
        const candidate = mapped.candidate;
        expect(candidate.sourceName).toBe("Nature");
        importRoot = mkdtempSync(resolve(tmpdir(), "e2e-openalex-import-"));
        const snapshotPath = resolve(importRoot, "openalex-fixture.json");
        writeFileSync(snapshotPath, JSON.stringify(importedSnapshot));

        expect(await db.select({ id: resources.id }).from(resources).where(fixtureIdentity)).toHaveLength(0);
        importAttempted = true;
        const importResult = await runOpenAcademicResourceImport([snapshotPath]);
        expect(importResult).toMatchObject({ ok: true, files: 1, records: 1, created: 1, updated: 0, skipped: 0, issues: [] });
        const rows = await db.select().from(resources).where(fixtureIdentity);
        expect(rows).toHaveLength(1);
        const importedRow = rows[0]!;
        expect(importedRow).toMatchObject({
          title: candidate.title, status: "published", externalProvider: "OpenAlex",
          externalRecordId: uniqueProviderRecordId, externalSnapshotHash: importedSnapshot.contentSha256
        });
        const resourceId = importedRow.id;
        const detailPath = `/resources/db-resource-${resourceId}`;

        const blockedOrigins: string[] = [];
        // Deny non-test origins; local requests and responses are never replaced.
        await context.route((url) => ![DEDICATED_E2E_BASE_URL, DEDICATED_E2E_API_ORIGIN].includes(url.origin), async (route) => {
          blockedOrigins.push(new URL(route.request().url()).origin);
          await route.abort("blockedbyclient");
        });
        const [searchResponse] = await Promise.all([
          page.waitForResponse((response) => procedureNames(response).includes("resources.unifiedSearch")),
          page.goto(`/resources?scope=all&type=paper&keyword=${encodeURIComponent(marker)}`, { waitUntil: "domcontentloaded" })
        ]);
        const search = await readTrpcData<{
          items: Array<{ id: number; title: string; sourceName: string | null; sourceKind: string; detailPath: string }>;
          total: number; sources: { resources: number; catalogs: number }; truncated: boolean;
        }>(searchResponse, "resources.unifiedSearch");
        expect(search).toMatchObject({ total: 1, sources: { resources: 1, catalogs: 0 }, truncated: false });
        expect(search.items).toEqual([expect.objectContaining({
          id: resourceId, title: candidate.title, sourceName: candidate.sourceName, sourceKind: "resource", detailPath
        })]);
        await expect(page.locator(".result-bar")).toContainText("统一检索");
        const card = page.locator(".resource-card", { hasText: candidate.title });
        await expect(card).toBeVisible();
        await expect(card.getByRole("link", { name: "详情", exact: true })).toHaveAttribute("href", detailPath);
        // Enter the viewport so the real scroll-reveal hook displays the card before capture.
        await card.scrollIntoViewIfNeeded();
        await expect(card).toHaveCSS("opacity", "1");
        await capturePage(page, testInfo, `openalex-search-${mode.name}.png`, "unified-search");

        const [detailResponse] = await Promise.all([
          page.waitForResponse((response) => procedureNames(response).includes("resources.byId")),
          card.getByRole("link", { name: "详情", exact: true }).click()
        ]);
        const detail = await readTrpcData<Record<string, unknown>>(detailResponse, "resources.byId");
        expect(detail).toMatchObject({
          id: resourceId, title: candidate.title, sourceName: candidate.sourceName, url: candidate.url,
          externalProvider: "OpenAlex", externalRecordId: uniqueProviderRecordId,
          externalSnapshotHash: importedSnapshot.contentSha256, rightsStatus: "official_link_only",
          metadata: { provider: "OpenAlex", snapshotHash: importedSnapshot.contentSha256 }
        });
        await expect(page).toHaveURL(detailPath);
        await expect(page.getByRole("heading", { name: candidate.title, exact: true })).toBeVisible();
        const source = page.locator(".resource-provenance-grid dl").filter({ has: page.getByText("来源 / 发表载体", { exact: true }) });
        await expect(source.locator("dd")).toHaveText(candidate.sourceName);
        await expect(source).toBeVisible();
        await expect(page.getByText(/仅提供经过核验的官方页面、永久标识符或馆藏目录跳转/)).toBeVisible();
        await expect(page.getByRole("link", { name: "访问官方资源页", exact: true })).toHaveAttribute("href", candidate.url);
        await capturePage(page, testInfo, `openalex-resource-${mode.name}.png`, "resource-detail");
        expect(blockedOrigins, "All browser requests must stay on the dedicated local services").toEqual([]);
        const evidencePath = testInfo.outputPath("openalex-api-evidence.json");
        writeFileSync(evidencePath, JSON.stringify({
          marker, resourceId, snapshotHash: importedSnapshot.contentSha256,
          imported: importResult.created, searchUrl: searchResponse.url(), search,
          detailUrl: detailResponse.url(), detail, viewport: mode.viewport, capturedAt: new Date().toISOString()
        }, null, 2));
        await testInfo.attach("openalex-api-evidence", {
          path: evidencePath,
          contentType: "application/json"
        });
      } finally {
        try {
          // The importer may write before throwing or before the numeric ID is read.
          if (importAttempted) {
            await db.delete(resources).where(fixtureIdentity);
            expect(await db.select({ id: resources.id }).from(resources).where(fixtureIdentity)).toHaveLength(0);
            writeFileSync(testInfo.outputPath("fixture-cleanup.json"), JSON.stringify({
              externalProvider: "OpenAlex", externalRecordId: uniqueProviderRecordId, remainingRows: 0
            }, null, 2));
          }
        } finally {
          if (importRoot) rmSync(importRoot, { recursive: true, force: true });
        }
      }
    });
  });
}
