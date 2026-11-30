import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import * as schema from "../../backend/src/db/schema.js";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, loginExportAccount, procedureInput, procedureNames, readExportResponse,
  removeExportAccounts, type ExportAccount
} from "./helpers/export-loop.js";

function privateCloneUrl() {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return url.protocol === "mysql:" && url.hostname === "127.0.0.1" && url.port === "3307"
      && /^\/annotations_visibility_e2e_[a-f0-9]+$/.test(url.pathname) && !url.search && !url.hash;
  } catch { return false; }
}
const enabled = process.env.ANNOTATIONS_BROWSER_SLOT === "1" && process.env.E2E_BASE_URL === EXPORT_BASE_URL && privateCloneUrl();
test.skip(!enabled, "Reserve 5190/8790 and set ANNOTATIONS_BROWSER_SLOT=1, E2E_BASE_URL and a private 3307 annotations_visibility_e2e_* DATABASE_URL; API must use the same clone");
test.describe.configure({ retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });

type Note = { id: number; resourceId: number; content: string; resourceTitle: string | null; subject: string | null;
  availability: "available" | "unavailable" };
type Notes = { items: Note[]; total: number; page: number; pageSize: number };

async function personalNotes(page: Page, reload = false) {
  const pending = page.waitForResponse(response => procedureNames(response).includes("annotations.listAllMine"));
  if (reload) await page.reload();
  else await page.goto(`/profile?tab=${encodeURIComponent("个人标注")}`);
  const data = await readExportResponse<Notes>(await pending, "annotations.listAllMine");
  await expect(page.locator(".profile-content > .panel-head h3")).toHaveText("个人标注");
  const notes = page.getByRole("region", { name: "个人标注", exact: true });
  await expect(notes.getByRole("status")).toHaveText(`共 ${data.total} 条标注`);
  await expect(notes.locator("article")).toHaveCount(data.items.length);
  return data;
}

async function annotationRequest(page: Page, procedure: string, input: Record<string, unknown>, mutation = true) {
  return page.evaluate(async ({ origin, procedure, input, mutation }) => {
    const token = sessionStorage.getItem("library-subject-agent-token");
    if (!token) throw new Error("Dedicated fixture session missing");
    const url = new URL(`/trpc/${procedure}`, origin);
    if (!mutation) url.searchParams.set("input", JSON.stringify(input));
    const response = await fetch(url, { method: mutation ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: mutation ? JSON.stringify(input) : undefined });
    const body = await response.json();
    return { status: response.status, code: body.error?.data?.code, data: body.result?.data };
  }, { origin: EXPORT_API_ORIGIN, procedure, input, mutation });
}

for (const mode of [
  { name: "desktop1280", viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
]) {
  test(`annotations preserve personal assets after withdrawal ${mode.name}`, async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    expect(enabled).toBe(true);
    const pool = mysql.createPool({ uri: process.env.DATABASE_URL!, timezone: "Z", connectionLimit: 3, connectTimeout: 5000 });
    const database = { db: drizzle(pool, { schema, mode: "default" }), pool, schema };
    const { db } = database;
    const marker = `annotations-e2e-${randomUUID().slice(0, 12)}`;
    let accounts: ExportAccount[] = [];
    const resourceIds: number[] = [];
    const contexts: BrowserContext[] = [];
    const errors: string[] = [];
    const blocked: string[] = [];
    const denied: number[] = [];
    const capture = async (page: Page, name: string) => {
      await page.evaluate(async () => { await document.fonts.ready; });
      const geometry = await page.getByRole("region", { name: "个人标注", exact: true }).evaluate(region => ({
        overflow: document.documentElement.scrollWidth - innerWidth,
        tabs: Array.from(document.querySelectorAll<HTMLElement>(".profile-tabs > button")).map(button => {
          const bounds = button.getBoundingClientRect();
          const container = button.parentElement!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          const text = range.getBoundingClientRect();
          return { label: button.textContent, width: bounds.width, height: bounds.height,
            left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
            textFits: text.left >= bounds.left - 1 && text.right <= bounds.right + 1 && text.top >= bounds.top - 1 && text.bottom <= bounds.bottom + 1,
            inside: bounds.left >= container.left - 1 && bounds.right <= container.right + 1,
            visible: getComputedStyle(button).visibility === "visible" && bounds.width > 0 && bounds.height > 0 };
        }),
        cards: Array.from(region.querySelectorAll("article")).map(article => {
          const bounds = article.getBoundingClientRect();
          return { width: bounds.width, controls: Array.from(article.querySelectorAll("button")).map(button => {
            const rect = button.getBoundingClientRect();
            return { width: rect.width, height: rect.height, inside: rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 };
          }) };
        })
      }));
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      expect(geometry.tabs.map(tab => tab.label)).toEqual(["个人信息", "学术成果", "浏览记录", "收藏资源", "个人标注", "报名活动", "反馈记录"]);
      for (const tab of geometry.tabs) {
        expect(tab.visible && tab.inside && tab.textFits, `Profile tab ${tab.label} must fit and remain visible`).toBe(true);
        if (mode.hasTouch) expect(tab.height).toBeGreaterThanOrEqual(44);
      }
      for (let index = 0; index < geometry.tabs.length; index++) for (const peer of geometry.tabs.slice(index + 1)) {
        const tab = geometry.tabs[index]!;
        expect(Math.min(tab.right, peer.right) - Math.max(tab.left, peer.left) > 1
          && Math.min(tab.bottom, peer.bottom) - Math.max(tab.top, peer.top) > 1, "Profile tabs must not overlap").toBe(false);
      }
      for (const card of geometry.cards) for (const button of card.controls) {
        expect(button.inside).toBe(true);
        expect(button.width).toBeGreaterThanOrEqual(44);
        expect(button.height).toBeGreaterThanOrEqual(44);
      }
      const path = testInfo.outputPath(`${mode.name}-${name}.png`);
      await page.screenshot({ path, fullPage: true, animations: "disabled" });
      await testInfo.attach(`${mode.name}-${name}`, { path, contentType: "image/png" });
      await testInfo.attach(`${mode.name}-${name}-geometry`, { body: JSON.stringify(geometry), contentType: "application/json" });
    };
    const activate = async (button: ReturnType<Page["getByRole"]>) => { if (mode.hasTouch) await button.tap(); else await button.click(); };
    try {
      const [selected] = await pool.query<mysql.RowDataPacket[]>("select database() as name");
      expect(selected[0]!.name).toBe(new URL(process.env.DATABASE_URL!).pathname.slice(1));
      accounts = await db.transaction(async tx => {
        const created: ExportAccount[] = [];
        for (let index = 0; index < 2; index++) {
          const username = `${marker}-${index}`;
          const password = randomBytes(24).toString("base64url");
          const salt = randomBytes(16).toString("hex");
          const email = `${username}@example.invalid`;
          const [user] = await tx.insert(schema.users).values({ name: "Annotations E2E", email, role: "user" });
          const id = Number(user.insertId);
          await tx.insert(schema.localUsers).values({ userId: id, username, displayName: "Annotations E2E", email,
            role: "user", status: "active", emailVerifiedAt: new Date(), sessionVersion: 1,
            passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}` });
          created.push({ id, username, password, role: "user" });
        }
        return created;
      });
      for (const title of ["公开阅读资源甲", "公开阅读资源乙"]) {
        const [row] = await db.insert(schema.resources).values({ title, subject: "工学", resourceType: "paper",
          status: "published", author: "Fixture author", sourceName: "Fixture source" });
        resourceIds.push(Number(row.insertId));
      }
      const pages: Page[] = [];
      for (const account of accounts) {
        const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: mode.viewport,
          hasTouch: mode.hasTouch, isMobile: mode.isMobile, locale: "zh-CN", serviceWorkers: "block",
          storageState: { cookies: [], origins: [] } });
        contexts.push(context);
        context.setDefaultTimeout(15_000);
        await context.route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
          blocked.push(new URL(route.request().url()).origin);
          await route.abort("blockedbyclient");
        });
        const page = await context.newPage();
        page.on("pageerror", error => errors.push(error.message));
        pages.push(page);
        await loginExportAccount(page, account);
      }
      const [a, b] = pages as [Page, Page];
      const create = async (page: Page, resourceId: number, content: string) => {
        await page.goto(`/resources/db-resource-${resourceId}`);
        const panel = page.locator(".resource-annotation-section");
        await panel.getByPlaceholder("记录你的阅读要点").fill(content);
        const pending = page.waitForResponse(response => procedureNames(response).includes("annotations.create"));
        await activate(panel.getByRole("button", { name: "保存标注", exact: true }));
        const result = await readExportResponse<{ id: number; ok: boolean }>(await pending, "annotations.create");
        await expect(panel.getByRole("listitem").filter({ hasText: content })).toBeVisible();
        return result.id;
      };
      const noteA = await create(a, resourceIds[0]!, "甲的个人阅读笔记，资源下架后仍保留。\n" + "LongReadingReference".repeat(8));
      await create(a, resourceIds[1]!, "乙资源的个人笔记");
      const noteB = await create(b, resourceIds[0]!, "另一个用户的私有笔记");
      const beforeA = await personalNotes(a);
      expect(beforeA.total).toBe(2);
      expect(beforeA.items.every(note => note.availability === "available")).toBe(true);
      expect((await personalNotes(b)).items.map(note => note.id)).toEqual([noteB]);
      await expect(a.getByTestId(`annotation-${noteA}`).getByRole("link")).toHaveAttribute("href", `/resources/db-resource-${resourceIds[0]}`);
      await capture(a, "published");

      await db.update(schema.resources).set({ status: "archived", title: "PRIVATE-TITLE-SENTINEL", subject: "PRIVATE-SUBJECT" }).where(eq(schema.resources.id, resourceIds[0]!));
      const afterA = await personalNotes(a, true);
      expect(afterA.total).toBe(2);
      expect(afterA.items.find(note => note.id === noteA)).toMatchObject({ resourceTitle: null, subject: null, availability: "unavailable",
        content: beforeA.items.find(note => note.id === noteA)!.content });
      expect(JSON.stringify(afterA)).not.toMatch(/PRIVATE-TITLE-SENTINEL|PRIVATE-SUBJECT/);
      const unavailable = a.getByTestId(`annotation-${noteA}`);
      await expect(unavailable.getByText("资源不可用", { exact: true })).toBeVisible();
      await expect(unavailable.getByRole("link")).toHaveCount(0);
      await expect(unavailable).not.toContainText("PRIVATE-");
      await expect(a.getByRole("link", { name: "公开阅读资源乙", exact: true })).toBeVisible();
      expect((await personalNotes(b, true)).items).toMatchObject([{ id: noteB, availability: "unavailable" }]);
      await capture(a, "unavailable");

      const snapshot = async () => ({
        notes: await db.select().from(schema.userResourceAnnotations).orderBy(schema.userResourceAnnotations.id),
        audits: await db.select().from(schema.auditLogs).orderBy(schema.auditLogs.id)
      });
      const beforeDenied = await snapshot();
      for (const [page, procedure, input] of [
        [a, "annotations.create", { resourceId: resourceIds[0], content: "Rejected new body" }],
        [b, "annotations.update", { id: noteA, content: "Rejected peer edit" }],
        [b, "annotations.remove", { id: noteA }]
      ] as const) {
        const result = await annotationRequest(page, procedure, input);
        expect(result).toMatchObject({ status: 404, code: "NOT_FOUND" });
        denied.push(result.status);
      }
      expect(await snapshot()).toEqual(beforeDenied);
      const own = await annotationRequest(b, "annotations.listMine", { resourceId: resourceIds[0] }, false);
      expect(own.status).toBe(200);
      expect(own.data.items.map((note: Note) => note.id)).toEqual([noteB]);

      await test.step("edit the retained body in the personal annotation dialog", async () => {
        await activate(unavailable.getByRole("button", { name: "编辑标注", exact: true }));
        const editor = a.getByTestId("personal-annotation-editor");
        await expect(editor).toBeVisible({ timeout: 5000 });
        await editor.locator("textarea").fill("下架后更新的个人笔记", { timeout: 5000 });
        await expect(editor.locator("textarea")).toHaveValue("下架后更新的个人笔记");
        await activate(editor.getByRole("button", { name: "保存标注", exact: true }));
        await expect(editor).toHaveCount(0, { timeout: 5000 });
      });
      await expect(unavailable).toContainText("下架后更新的个人笔记");
      await personalNotes(a, true);
      await expect(unavailable).toContainText("下架后更新的个人笔记");
      expect((await db.select().from(schema.userResourceAnnotations).where(eq(schema.userResourceAnnotations.id, noteA)))[0]?.content).toBe("下架后更新的个人笔记");
      await capture(a, "edited");
      const deleteNote = async (id: number) => {
        await activate(a.getByTestId(`annotation-${id}`).getByRole("button", { name: "删除标注", exact: true }));
        const dialog = a.getByTestId("personal-annotation-delete");
        await activate(dialog.getByRole("button", { name: "确认删除", exact: true }));
        await expect(dialog).toHaveCount(0);
        await expect(a.getByTestId(`annotation-${id}`)).toHaveCount(0);
      };
      await deleteNote(noteA);
      expect((await personalNotes(a, true)).total).toBe(1);
      expect((await db.select().from(schema.userResourceAnnotations).where(eq(schema.userResourceAnnotations.id, noteB)))[0]?.content).toBe("另一个用户的私有笔记");

      await db.insert(schema.userResourceAnnotations).values(Array.from({ length: 20 }, (_, index) => ({
        userId: accounts[0]!.id, resourceId: resourceIds[0]!, content: `分页保留笔记 ${index + 1}`,
        createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z")
      })));
      expect((await personalNotes(a, true)).total).toBe(21);
      const next = a.waitForResponse(response => procedureNames(response).includes("annotations.listAllMine"));
      await activate(a.getByRole("button", { name: "下一页", exact: true }));
      const lastPage = await readExportResponse<Notes>(await next, "annotations.listAllMine");
      expect(lastPage.page).toBe(2);
      expect(lastPage.items).toHaveLength(1);
      expect(lastPage.items[0]!.availability).toBe("unavailable");
      await capture(a, "last-page");
      await deleteNote(lastPage.items[0]!.id);
      await expect(a.getByRole("region", { name: "个人标注", exact: true }).getByRole("status")).toHaveText("共 20 条标注");
      await expect(a.getByRole("region", { name: "个人标注", exact: true }).locator("article")).toHaveCount(20);
      await expect(a.getByRole("navigation", { name: "分页导航", exact: true })).toHaveCount(0);
      const [extra] = await db.insert(schema.userResourceAnnotations).values({ userId: accounts[0]!.id,
        resourceId: resourceIds[0]!, content: "另一标签删除前新增的笔记" });
      expect(Number(extra.insertId)).toBeGreaterThan(0);
      expect((await personalNotes(a, true)).total).toBe(21);
      const secondPageResponse = a.waitForResponse(response => procedureNames(response).includes("annotations.listAllMine"));
      await activate(a.getByRole("button", { name: "下一页", exact: true }));
      const secondPage = await readExportResponse<Notes>(await secondPageResponse, "annotations.listAllMine");
      expect(secondPage.page).toBe(2);
      const otherTab = await a.context().newPage();
      await otherTab.goto(`${EXPORT_BASE_URL}/login`);
      const session = await a.evaluate(() => ({ user: sessionStorage.getItem("library-subject-agent-user"), token: sessionStorage.getItem("library-subject-agent-token") }));
      await otherTab.evaluate(session => {
        sessionStorage.setItem("library-subject-agent-user", session.user!);
        sessionStorage.setItem("library-subject-agent-token", session.token!);
      }, session);
      await otherTab.bringToFront();
      await personalNotes(otherTab);
      expect(await annotationRequest(otherTab, "annotations.remove", { id: secondPage.items[0]!.id })).toMatchObject({ status: 200, data: { ok: true } });
      await test.step("real API pagination after a headless simulated visibility notification", async () => {
        const pageResponse = (page: number) => a.waitForResponse(response => procedureNames(response).includes("annotations.listAllMine")
          && procedureInput(response.request(), "annotations.listAllMine")?.page === page, { timeout: 5000 });
        const focusRefetch = pageResponse(2);
        const clampedRefetch = pageResponse(1);
        await a.bringToFront();
        await expect.poll(() => a.evaluate(() => document.visibilityState), { timeout: 5000 }).toBe("visible");
        // Automation can keep both tabs visible; deliver the visibility notification
        // to the real query listener without reloading or replacing page-two state.
        await a.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        const refreshedPage = await readExportResponse<Notes>(await focusRefetch, "annotations.listAllMine");
        expect(refreshedPage).toMatchObject({ page: 2, total: 20, items: [] });
        const clampedPage = await readExportResponse<Notes>(await clampedRefetch, "annotations.listAllMine");
        expect(clampedPage).toMatchObject({ page: 1, total: 20 });
        expect(clampedPage.items).toHaveLength(20);
        await expect(a.getByRole("region", { name: "个人标注", exact: true }).locator("article")).toHaveCount(20);
        await expect(a.getByRole("region", { name: "个人标注", exact: true }).getByRole("status")).toHaveText("共 20 条标注");
        await expect(a.getByText("还没有个人标注。", { exact: true })).toHaveCount(0);
        await expect(a.getByRole("navigation", { name: "分页导航", exact: true })).toHaveCount(0);
      });
      await capture(a, "cross-tab-page-recovered");
      await otherTab.close();
      expect(errors).toEqual([]);
      expect(blocked).toEqual([]);
      await testInfo.attach("annotations-checks", { body: JSON.stringify({ mode: mode.name, originalTotal: 2, withdrawnTotal: 2,
        lastPageTotal: 21, totalAfterLastPageDelete: 20, deniedStatuses: denied, pageErrors: errors.length, externalRequests: blocked.length,
        privateClone: true, unavailableHasNoLinks: true, ownEditPersisted: true, peerBodyPreserved: true,
        sevenProfileTabsFit: true, crossTabPageRecovered: true, visibilityNotificationDeliveredByHarness: true,
        visibilityScenario: "真实API+headless模拟可见性事件", physicalTabVisibilityEventVerified: false }), contentType: "application/json" });
    } finally {
      try { for (const context of contexts) await context.close(); }
      finally {
        try {
          if (accounts.length) {
            const ids = accounts.map(account => account.id);
            await db.delete(schema.userResourceAnnotations).where(inArray(schema.userResourceAnnotations.userId, ids));
            await db.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, ids));
            await db.delete(schema.notifications).where(inArray(schema.notifications.userId, ids));
            await removeExportAccounts(database, accounts);
            const remaining = {
              notes: (await db.select().from(schema.userResourceAnnotations).where(inArray(schema.userResourceAnnotations.userId, ids))).length,
              users: (await db.select().from(schema.users).where(inArray(schema.users.id, ids))).length,
              localUsers: (await db.select().from(schema.localUsers).where(inArray(schema.localUsers.userId, ids))).length,
              browseRecords: (await db.select().from(schema.browseRecords).where(inArray(schema.browseRecords.userId, ids))).length,
              audits: (await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids))).length,
              securityEvents: (await db.select().from(schema.authSecurityEvents).where(inArray(schema.authSecurityEvents.userId, ids))).length
            };
            await testInfo.attach("annotations-account-cleanup", { body: JSON.stringify(remaining), contentType: "application/json" });
            expect(Object.values(remaining).every(value => value === 0)).toBe(true);
          }
          if (resourceIds.length) {
            await db.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));
            expect(await db.select().from(schema.resources).where(inArray(schema.resources.id, resourceIds))).toEqual([]);
            await testInfo.attach("annotations-resource-cleanup", { body: JSON.stringify({ remainingResources: 0 }), contentType: "application/json" });
          }
        } finally { await pool.end(); }
      }
    }
  });
}
