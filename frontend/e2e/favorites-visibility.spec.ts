import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, removeExportAccounts, loginExportAccount, procedureNames,
  readExportResponse, type ExportAccount
} from "./helpers/export-loop.js";

// Explicit opt-in prevents this writer from taking another agent's shared browser slot.
test.skip(!exportEnvironmentEnabled || process.env.FAVORITES_BROWSER_SLOT !== "1",
  `${exportEnvironmentReason}; also reserve the browser slot and set FAVORITES_BROWSER_SLOT=1`);
test.describe.configure({ retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });

type FavoriteList = { items: Array<{ resourceId: number; title: string }> };

async function profileFavorites(page: Page, reload = false) {
  const pending = page.waitForResponse(response => procedureNames(response).includes("favorites.listMine"));
  if (reload) await page.reload();
  else await page.goto(`/profile?tab=${encodeURIComponent("收藏资源")}`);
  const result = await readExportResponse<FavoriteList>(await pending, "favorites.listMine");
  await expect(page.locator(".profile-content h3")).toHaveText("收藏资源");
  const rows = page.locator(".profile-content .profile-fields > label");
  await expect(rows).toHaveCount(result.items.length * 2);
  await expect(rows.filter({ hasText: "收藏资源" }).locator("span")).toHaveText(result.items.map(row => row.title));
  return result;
}

async function mutateFavorite(page: Page, procedure: "favorites.add" | "favorites.remove", id: number) {
  return page.evaluate(async ({ origin, procedure, id }) => {
    const token = sessionStorage.getItem("library-subject-agent-token");
    if (!token) throw new Error("Dedicated fixture session missing");
    const response = await fetch(`${origin}/trpc/${procedure}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ id })
    });
    const body = await response.json();
    return { status: response.status, code: body.error?.data?.code, data: body.result?.data };
  }, { origin: EXPORT_API_ORIGIN, procedure, id });
}

for (const mode of [
  { name: "desktop1280", viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
]) {
  test(`favorites published flow, withdrawal and two-user isolation ${mode.name}`, async ({ browser }, testInfo) => {
    test.setTimeout(90_000);
    const database = await openExportDatabase();
    const { db, schema } = database;
    const marker = `favorites-e2e-${randomUUID().slice(0, 12)}`;
    let accounts: ExportAccount[] = [];
    const resourceIds: number[] = [];
    const contexts: BrowserContext[] = [];
    const errors: string[] = [];
    const blocked: string[] = [];
    const evidence = { mode: mode.name, viewport: mode.viewport, visibleCounts: {} as Record<string, number>,
      deniedStatuses: [] as number[], retainedAfterWithdrawal: 0 };
    const capture = async (page: Page, name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await testInfo.attach(`favorites-${mode.name}-${name}`, {
        body: await page.screenshot({ fullPage: false, animations: "disabled" }), contentType: "image/png"
      });
    };
    try {
      accounts = await db.transaction(async tx => {
        const created: ExportAccount[] = [];
        for (let index = 0; index < 2; index++) {
          const username = `${marker}-${index}`;
          const password = randomBytes(24).toString("base64url");
          const salt = randomBytes(16).toString("hex");
          const email = `${username}@example.invalid`;
          const [user] = await tx.insert(schema.users).values({ name: "Favorites E2E", email, role: "user" });
          const id = Number(user.insertId);
          await tx.insert(schema.localUsers).values({ userId: id, username, displayName: "Favorites E2E", email,
            role: "user", status: "active", emailVerifiedAt: new Date(), sessionVersion: 1,
            passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}` });
          created.push({ id, username, password, role: "user" });
        }
        return created;
      });
      for (const [index, status] of (["published", "published", "pending"] as const).entries()) {
        const [resource] = await db.insert(schema.resources).values({ title: `${marker}-${index}`, subject: "工学",
          resourceType: "paper", status, author: "Fixture author", sourceName: "Fixture source" });
        resourceIds.push(Number(resource.insertId));
      }
      const pages: Page[] = [];
      for (const account of accounts) {
        const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: mode.viewport,
          hasTouch: mode.hasTouch, isMobile: mode.isMobile, serviceWorkers: "block",
          storageState: { cookies: [], origins: [] }, locale: "zh-CN" });
        contexts.push(context);
        await context.route(url => ![EXPORT_API_ORIGIN, EXPORT_BASE_URL].includes(url.origin), async route => {
          blocked.push(new URL(route.request().url()).origin);
          await route.abort("blockedbyclient");
        });
        const page = await context.newPage();
        page.on("pageerror", error => errors.push(error.message));
        pages.push(page);
        await loginExportAccount(page, account);
      }
      const [a, b] = pages as [Page, Page];
      const toggle = async (page: Page, id: number, add: boolean) => {
        await page.goto(`/resources/db-resource-${id}`);
        const button = page.getByRole("button", { name: add ? "收藏资源" : "取消收藏", exact: true });
        const pending = page.waitForResponse(response => procedureNames(response).includes(add ? "favorites.add" : "favorites.remove"));
        if (mode.hasTouch) await button.tap(); else await button.click();
        expect(await readExportResponse<{ ok: boolean }>(await pending, add ? "favorites.add" : "favorites.remove")).toMatchObject({ ok: true });
        await expect(page.getByRole("button", { name: add ? "取消收藏" : "收藏资源", exact: true })).toBeVisible();
      };
      await toggle(a, resourceIds[0]!, true);
      await toggle(a, resourceIds[1]!, true);
      expect((await profileFavorites(b)).items).toEqual([]);
      await toggle(b, resourceIds[0]!, true);
      const beforeA = await profileFavorites(a);
      const beforeB = await profileFavorites(b);
      expect(beforeA.items.map(row => row.resourceId).sort()).toEqual(resourceIds.slice(0, 2).sort());
      expect(beforeB.items.map(row => row.resourceId)).toEqual([resourceIds[0]]);
      evidence.visibleCounts.beforeA = beforeA.items.length;
      evidence.visibleCounts.beforeB = beforeB.items.length;
      await capture(a, "published-a");

      await db.update(schema.resources).set({ status: "archived" }).where(eq(schema.resources.id, resourceIds[0]!));
      const afterA = await profileFavorites(a, true);
      const afterB = await profileFavorites(b, true);
      expect(afterA.items.map(row => row.resourceId)).toEqual([resourceIds[1]]);
      expect(afterB.items).toEqual([]);
      evidence.visibleCounts.afterA = afterA.items.length;
      evidence.visibleCounts.afterB = afterB.items.length;
      await capture(a, "withdrawn-a");
      await expect(b.locator(".profile-content .empty-state")).toBeVisible();
      const actorIds = accounts.map(account => account.id);
      const snapshot = async () => ({
        favorites: await db.select().from(schema.resourceFavorites).where(inArray(schema.resourceFavorites.userId, actorIds)).orderBy(schema.resourceFavorites.id),
        audits: await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, actorIds)).orderBy(schema.auditLogs.id)
      });
      const before = await snapshot();
      for (const page of pages) {
        for (const id of [resourceIds[0]!, resourceIds[2]!]) {
          const rejected = await mutateFavorite(page, "favorites.add", id);
          expect(rejected).toMatchObject({ status: 404, code: "NOT_FOUND" });
          evidence.deniedStatuses.push(rejected.status);
        }
      }
      expect(await snapshot()).toEqual(before);
      expect(before.favorites).toHaveLength(3);
      evidence.retainedAfterWithdrawal = before.favorites.length;
      await toggle(a, resourceIds[1]!, false);
      expect((await profileFavorites(a)).items).toEqual([]);
      expect(await mutateFavorite(b, "favorites.remove", resourceIds[0]!)).toMatchObject({ status: 200, data: { ok: true } });
      expect(await db.select().from(schema.resourceFavorites).where(eq(schema.resourceFavorites.userId, accounts[1]!.id))).toEqual([]);
      expect(errors).toEqual([]);
      expect(blocked).toEqual([]);
      for (const [index, page] of pages.entries()) {
        await capture(page, `${index}-empty`);
      }
      await testInfo.attach("favorites-evidence", { body: JSON.stringify({ ...evidence,
        pageErrors: errors, blockedExternalRequests: blocked.length }), contentType: "application/json" });
    } finally {
      try {
        for (const context of contexts) await context.close();
      } finally {
        try {
          if (accounts.length) {
            const ids = accounts.map(account => account.id);
            await db.delete(schema.resourceFavorites).where(inArray(schema.resourceFavorites.userId, ids));
            await db.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, ids));
            await db.delete(schema.notifications).where(inArray(schema.notifications.userId, ids));
            await removeExportAccounts(database, accounts);
            expect(await db.select().from(schema.resourceFavorites).where(inArray(schema.resourceFavorites.userId, ids))).toEqual([]);
            const remaining = {
              favorites: (await db.select().from(schema.resourceFavorites).where(inArray(schema.resourceFavorites.userId, ids))).length,
              browseRecords: (await db.select().from(schema.browseRecords).where(inArray(schema.browseRecords.userId, ids))).length,
              users: (await db.select().from(schema.users).where(inArray(schema.users.id, ids))).length,
              localUsers: (await db.select().from(schema.localUsers).where(inArray(schema.localUsers.userId, ids))).length,
              audits: (await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids))).length,
              securityEvents: (await db.select().from(schema.authSecurityEvents).where(inArray(schema.authSecurityEvents.userId, ids))).length
            };
            await testInfo.attach("favorites-account-cleanup", { body: JSON.stringify(remaining), contentType: "application/json" });
            expect(Object.values(remaining).every(count => count === 0)).toBe(true);
          }
          if (resourceIds.length) {
            await db.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));
            expect(await db.select().from(schema.resources).where(inArray(schema.resources.id, resourceIds))).toEqual([]);
            await testInfo.attach("favorites-resource-cleanup", { body: JSON.stringify({ remainingResources: 0 }), contentType: "application/json" });
          }
        } finally { await database.pool.end(); }
      }
    }
  });
}
