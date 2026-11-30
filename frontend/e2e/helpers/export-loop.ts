import { expect, type Page, type Request, type Response, type TestInfo } from "@playwright/test";
import { randomBytes, scryptSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

export const EXPORT_BASE_URL = "http://127.0.0.1:5190";
export const EXPORT_API_ORIGIN = "http://127.0.0.1:8790";
export const exportViewports = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 }
];

export function isDedicatedExportDatabase(value = process.env.DATABASE_URL): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "mysql:" && url.hostname === "127.0.0.1" && url.port === "3307"
      && url.pathname === "/subject_agent_test" && url.username === "subject_agent"
      && !url.search && !url.hash;
  } catch { return false; }
}

export const exportEnvironmentEnabled = process.env.E2E_BASE_URL === EXPORT_BASE_URL
  && isDedicatedExportDatabase();
export const exportEnvironmentReason = "显式设置 E2E_BASE_URL=http://127.0.0.1:5190 和独立 3307/subject_agent_test 的 DATABASE_URL 后运行";

// No backend env/client import: discovery and type checks cannot load a fallback database URL.
export async function openExportDatabase() {
  expect(exportEnvironmentEnabled, exportEnvironmentReason).toBe(true);
  expect(isDedicatedExportDatabase()).toBe(true);
  const mysql = await import("mysql2/promise");
  const { drizzle } = await import("drizzle-orm/mysql2");
  const schema = await import("../../../backend/src/db/schema.js");
  const pool = mysql.createPool({ uri: process.env.DATABASE_URL!, timezone: "Z", connectionLimit: 3, connectTimeout: 5000 });
  return { db: drizzle(pool, { schema, mode: "default" }), pool, schema };
}

export type ExportDatabase = Awaited<ReturnType<typeof openExportDatabase>>;
export type ExportAccount = { id: number; username: string; password: string; role: "admin" | "user" };

export async function createExportAccounts(database: ExportDatabase, marker: string): Promise<ExportAccount[]> {
  const { users, localUsers } = database.schema;
  return database.db.transaction(async (tx) => {
    const accounts: ExportAccount[] = [];
    for (const role of ["admin", "user"] as const) {
      const username = `${marker}-${role}`;
      const password = randomBytes(24).toString("base64url");
      const salt = randomBytes(16).toString("hex");
      const email = `${username}@example.invalid`;
      const [created] = await tx.insert(users).values({ name: `Export E2E ${role}`, email, role });
      const id = Number(created.insertId);
      await tx.insert(localUsers).values({
        userId: id, username, displayName: `Export E2E ${role}`, email, role,
        passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}`,
        status: "active", emailVerifiedAt: new Date(), sessionVersion: 1
      });
      accounts.push({ id, username, password, role });
    }
    return accounts;
  });
}

export async function removeExportAccounts(database: ExportDatabase, accounts: ExportAccount[]) {
  if (!accounts.length) return;
  const { inArray } = await import("drizzle-orm");
  const { schema, db } = database;
  const ids = accounts.map((account) => account.id);
  await db.transaction(async (tx) => {
    await tx.delete(schema.authVerificationTokens).where(inArray(schema.authVerificationTokens.userId, ids));
    await tx.delete(schema.authSecurityEvents).where(inArray(schema.authSecurityEvents.userId, ids));
    await tx.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids));
    await tx.delete(schema.userProfiles).where(inArray(schema.userProfiles.userId, ids));
    await tx.delete(schema.localUsers).where(inArray(schema.localUsers.userId, ids));
    await tx.delete(schema.users).where(inArray(schema.users.id, ids));
  });
  expect(await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.id, ids))).toEqual([]);
  expect(await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids))).toEqual([]);
}

export function procedureNames(request: Request | Response): string[] {
  const pathname = new URL(request.url()).pathname;
  return pathname.startsWith("/trpc/") ? decodeURIComponent(pathname.slice(6)).split(",") : [];
}

export function procedureInput(request: Request, procedure: string): Record<string, unknown> | undefined {
  const index = procedureNames(request).indexOf(procedure);
  if (index < 0) return undefined;
  const url = new URL(request.url());
  const inputs = JSON.parse(url.searchParams.get("input") ?? request.postData() ?? "{}");
  return url.searchParams.get("batch") === "1" ? inputs[index] : inputs;
}

export async function readExportResponse<T>(response: Response, procedure: string): Promise<T> {
  expect(new URL(response.url()).origin).toBe(EXPORT_API_ORIGIN);
  expect(response.status()).toBe(200);
  const index = procedureNames(response).indexOf(procedure);
  expect(index).toBeGreaterThanOrEqual(0);
  const body = await response.json();
  const envelope = Array.isArray(body) ? body[index] : body;
  expect(envelope?.error, `${procedure} must succeed inside its batch`).toBeUndefined();
  expect(envelope?.result).toBeDefined();
  return envelope.result.data as T;
}

export type ExportReply<T> = { status: number; data?: T; error?: { code: string; message: string } };

export async function browserExportQuery<T>(page: Page, procedure: string, input?: Record<string, unknown>): Promise<ExportReply<T>> {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const url = new URL(`/trpc/${procedure}`, origin);
    if (input !== undefined) url.searchParams.set("input", JSON.stringify(input));
    const response = await fetch(url, {
      credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}
    });
    const body = await response.json();
    return { status: response.status, data: body.result?.data,
      error: body.error ? { code: body.error.data?.code, message: body.error.message } : undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
}

export function exportSuccess<T>(reply: ExportReply<T>): T {
  expect(reply.status, reply.error?.message).toBe(200);
  expect(reply.error).toBeUndefined();
  expect(reply.data).toBeDefined();
  return reply.data!;
}

export async function loginExportAccount(page: Page, account: ExportAccount) {
  const destination = account.role === "admin" ? "/admin" : "/resources";
  await page.goto(`/login?role=${account.role}&returnTo=${encodeURIComponent(destination)}`);
  await page.getByLabel("用户名", { exact: true }).fill(account.username);
  await page.getByPlaceholder("输入密码", { exact: true }).fill(account.password);
  await page.locator(".auth-agreement input").check();
  const pending = page.waitForResponse((response) => procedureNames(response).includes("localAuth.login"));
  await page.getByRole("button", { name: "登录", exact: true }).click();
  // Never attach the login body or token-bearing request headers to evidence.
  const response = await pending;
  expect(new URL(response.url()).origin).toBe(EXPORT_API_ORIGIN);
  expect(response.status()).toBe(200);
  await expect(page).toHaveURL(destination);
  expect(exportSuccess(await browserExportQuery<{ id: number; role: string }>(page, "auth.me")))
    .toMatchObject({ id: account.id, role: account.role });
}

export async function downloadExport(page: Page, procedure: string, filename: string, testInfo: TestInfo, artifactName = filename) {
  const pendingResponse = page.waitForResponse((response) => procedureNames(response).includes(procedure));
  const pendingDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出 CSV", exact: true }).click();
  const response = await pendingResponse;
  const csv = await readExportResponse<string>(response, procedure);
  const download = await pendingDownload;
  expect(download.suggestedFilename()).toBe(filename);
  const path = testInfo.outputPath(artifactName);
  await download.saveAs(path);
  expect(await readFile(path, "utf8")).toBe(csv);
  expect(csv.charCodeAt(0)).toBe(0xFEFF);
  await testInfo.attach(artifactName, { path, contentType: "text/csv" });
  return { csv, input: procedureInput(response.request(), procedure) };
}

export async function captureExportPage(page: Page, testInfo: TestInfo, name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  // Full-page capture does not trigger the real below-fold reveal observer by itself.
  for (const card of await page.locator(".resource-card, .admin-kpis > article").all()) {
    await card.evaluate((element) => element.scrollIntoView({ behavior: "instant", block: "center" }));
    await expect(card).toHaveCSS("opacity", "1");
  }
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  const banner = page.locator(".page-banner .container");
  if (await banner.count()) await expect(banner).toHaveCSS("opacity", "1");
  const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  await testInfo.attach(name, { path, contentType: "image/png" });
  expect(horizontalOverflow).toBeLessThanOrEqual(1);
  // Static opacity:0 cards survive animations:"disabled" and leave full-height blank rows.
  const resourceLayout = await page.evaluate(() => {
    const grid = document.querySelector<HTMLElement>(".resource-grid");
    const cards = Array.from(grid?.querySelectorAll<HTMLElement>(":scope > .resource-card") ?? []);
    const pagination = grid?.parentElement?.querySelector<HTMLElement>(":scope > .pagination");
    if (!grid || !cards.length || !pagination) return null;
    const gridRect = grid.getBoundingClientRect();
    const gridStyle = getComputedStyle(grid);
    return {
      viewport: { width: innerWidth, height: innerHeight },
      pagination: { text: pagination.textContent, top: pagination.getBoundingClientRect().top + scrollY,
        marginTop: parseFloat(getComputedStyle(pagination).marginTop) },
      grid: { top: gridRect.top + scrollY, bottom: gridRect.bottom + scrollY, height: gridRect.height,
        rowGap: parseFloat(gridStyle.rowGap), minHeight: gridStyle.minHeight,
        contentVisibility: gridStyle.contentVisibility, containIntrinsicSize: gridStyle.containIntrinsicSize },
      cards: cards.map((card) => {
        const rect = card.getBoundingClientRect();
        const style = getComputedStyle(card);
        return { top: rect.top + scrollY, bottom: rect.bottom + scrollY, width: rect.width, height: rect.height,
          opacity: style.opacity, visibility: style.visibility, transform: style.transform };
      })
    };
  });
  if (resourceLayout) {
    const geometryPath = testInfo.outputPath(`${name}-geometry.json`);
    await writeFile(geometryPath, `${JSON.stringify(resourceLayout, null, 2)}\n`);
    await testInfo.attach(`${name}-geometry`, { contentType: "application/json", path: geometryPath });
    const rowBounds: Array<{ top: number; bottom: number }> = [];
    for (const card of resourceLayout.cards) {
      expect(card.opacity, "Every card must remain opaque after full-page capture").toBe("1");
      expect(card.visibility).toBe("visible");
      expect(card.transform).toBe("none");
      expect(card.width).toBeGreaterThan(0);
      expect(card.height).toBeGreaterThan(0);
      const row = rowBounds.find((value) => Math.abs(value.top - card.top) <= 1);
      if (row) row.bottom = Math.max(row.bottom, card.bottom);
      else rowBounds.push({ top: card.top, bottom: card.bottom });
    }
    rowBounds.sort((left, right) => left.top - right.top);
    for (let index = 1; index < rowBounds.length; index++) {
      const gap = rowBounds[index]!.top - rowBounds[index - 1]!.bottom;
      expect(Math.abs(gap - resourceLayout.grid.rowGap), "Resource rows must not leave unexplained vertical gaps").toBeLessThanOrEqual(1);
    }
    const lastBottom = rowBounds.at(-1)!.bottom;
    expect(Math.abs(resourceLayout.grid.bottom - lastBottom), "Grid must end at its final visible row").toBeLessThanOrEqual(1);
    expect(Math.abs(resourceLayout.pagination.top - lastBottom - resourceLayout.pagination.marginTop),
      "Pagination must follow the final visible row at the configured spacing").toBeLessThanOrEqual(1);
  }
  const adminKpis = await page.locator(".admin-kpis > article").evaluateAll((cards) => cards.map((card) => {
    const bounds = card.getBoundingClientRect();
    return {
      label: card.querySelector("span")?.textContent,
      bounds: { left: bounds.left, right: bounds.right, top: bounds.top + scrollY, bottom: bounds.bottom + scrollY },
      texts: Array.from(card.querySelectorAll<HTMLElement>(":scope > span, :scope > b, :scope > em")).map((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return { tag: element.tagName, text: element.textContent,
          rects: Array.from(range.getClientRects()).map((rect) => ({ left: rect.left, right: rect.right,
            top: rect.top + scrollY, bottom: rect.bottom + scrollY })) };
      })
    };
  }));
  if (new URL(page.url()).pathname === "/admin") expect(adminKpis).toHaveLength(5);
  if (adminKpis.length) {
    const geometryPath = testInfo.outputPath(`${name}-admin-kpis-geometry.json`);
    await writeFile(geometryPath, `${JSON.stringify(adminKpis, null, 2)}\n`);
    await testInfo.attach(`${name}-admin-kpis-geometry`, { contentType: "application/json", path: geometryPath });
    for (const card of adminKpis) {
      expect(card.texts).toHaveLength(3);
      for (const text of card.texts) {
        expect(text.rects.length, `${card.label}: ${text.text} must have rendered text`).toBeGreaterThan(0);
        for (const rect of text.rects) {
          const message = `${card.label}: ${text.text} must fit inside its card`;
          expect(rect.left, message).toBeGreaterThanOrEqual(card.bounds.left - 1);
          expect(rect.right, message).toBeLessThanOrEqual(card.bounds.right + 1);
          expect(rect.top, message).toBeGreaterThanOrEqual(card.bounds.top - 1);
          expect(rect.bottom, message).toBeLessThanOrEqual(card.bounds.bottom + 1);
        }
      }
    }
  }
}
