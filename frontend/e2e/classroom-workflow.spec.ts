import { expect, test, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { eq, inArray } from "drizzle-orm";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  loginExportAccount, openExportDatabase, procedureInput, procedureNames, readExportResponse
} from "./helpers/export-loop.js";

// Companion UI evidence for SW13/14; this is not the concurrent-session benchmark.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, trace: "off", video: "off", screenshot: "off" });

const modes = [
  { name: "desktop1280", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "narrow390", viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  { name: "touch320", viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true }
] as const;
type Mode = typeof modes[number];
type ClassroomFixture = Awaited<ReturnType<typeof import("../../backend/scripts/lib/classroom-fixture.js").createClassroomFixture>>;
type Resource = { id: number; title: string; subject: string; resourceType: string; status: string };
type ResourceList = { items: Resource[]; total: number; page: number; pageSize: number };
type AnnotationList = { items: Array<{ id: number; resourceId: number; content: string }> };
type Stats = { annotations: number; browsed: number; favorites: number; publications: number;
  registrations: number; reports: number; journalReviews: number };

async function attachJson(testInfo: TestInfo, name: string, value: unknown) {
  const path = testInfo.outputPath(`${name}.json`);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  await testInfo.attach(name, { path, contentType: "application/json" });
}

async function activate(locator: Locator, mode: Mode) {
  if (mode.hasTouch) await locator.tap();
  else await locator.click();
}

async function observe<T>(page: Page, procedure: string, action: () => Promise<unknown>, input?: Record<string, unknown>) {
  const pending = page.waitForResponse((response) => procedureNames(response).includes(procedure)
    && (!input || Object.entries(input).every(([key, value]) => procedureInput(response.request(), procedure)?.[key] === value)));
  await action();
  const response = await pending;
  return { input: procedureInput(response.request(), procedure), data: await readExportResponse<T>(response, procedure) };
}

async function navigate(page: Page, mode: Mode, name: "个人中心" | "学科资源") {
  const menu = page.getByRole("button", { name: "打开导航菜单", exact: true });
  if (await menu.isVisible()) {
    await activate(menu, mode);
    await activate(page.getByRole("navigation", { name: "移动端导航" }).getByRole("link", { name, exact: true }), mode);
  } else {
    await activate(page.locator("header").getByRole("link", { name, exact: true }), mode);
  }
}

async function statsFromUi(page: Page, mode: Mode, annotations: number, browsed: number, reload = false) {
  const result = await observe<Stats>(page, "stats.overview", () => reload ? page.reload() : navigate(page, mode, "个人中心"));
  await expect(page).toHaveURL("/profile");
  expect(result.data).toEqual({ annotations, browsed, favorites: 0, publications: 0, registrations: 0, reports: 0, journalReviews: 0 });
  const stats = page.getByRole("region", { name: "个人使用统计" });
  await expect(stats).toBeVisible();
  await expect(stats.locator("label", { hasText: "个人标注" }).locator("span")).toHaveText(String(annotations));
  await expect(stats.locator("label", { hasText: "浏览记录" }).locator("span")).toHaveText(String(browsed));
  return result.data;
}

async function capture(page: Page, mode: Mode, testInfo: TestInfo, name: string, focus: Locator) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await focus.scrollIntoViewIfNeeded();
  await expect(focus).toBeVisible();
  await focus.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const headerHeight = document.querySelector("header")?.getBoundingClientRect().height ?? 0;
    window.scrollTo({ top: Math.max(0, rect.top + scrollY - headerHeight - (innerHeight - headerHeight - rect.height) / 2),
      left: 0, behavior: "instant" });
  });
  await expect.poll(() => focus.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const headerBottom = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
    return rect.top >= headerBottom && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
  }), { message: "Evidence must show the whole target below the fixed header" }).toBe(true);
  const geometry = await page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight },
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    visualWidth: visualViewport?.width,
    touchPoints: navigator.maxTouchPoints,
    scrollY
  }));
  const path = testInfo.outputPath(`${name}.png`);
  // Full-page screenshots can resize the mobile layout viewport and conceal touch-only defects.
  const png = await page.screenshot({ path, fullPage: false, animations: "disabled", scale: "css" });
  await testInfo.attach(name, { path, contentType: "image/png" });
  await attachJson(testInfo, `${name}-geometry`, geometry);
  expect(page.viewportSize()).toEqual(mode.viewport);
  expect(png.readUInt32BE(16)).toBe(mode.viewport.width);
  expect(png.readUInt32BE(20)).toBe(mode.viewport.height);
  expect(geometry.viewport).toEqual(mode.viewport);
  expect(geometry.scrollWidth - geometry.clientWidth, "The real viewport must not overflow horizontally").toBeLessThanOrEqual(1);
  expect(geometry.touchPoints > 0).toBe(mode.hasTouch);
}

async function searchAndOpen(page: Page, mode: Mode, fixture: ClassroomFixture, seeded: Resource[], target: Resource, testInfo: TestInfo, actor: string) {
  await navigate(page, mode, "学科资源");
  const search = page.getByPlaceholder("搜索资源标题、作者或关键词", { exact: true });
  const submit = page.locator(".search-row").getByRole("button", { name: "搜索", exact: true });
  await search.fill(fixture.query);
  const searched = await observe<ResourceList>(page, "resources.list", () => activate(submit, mode), { keyword: fixture.query });
  expect(searched.data).toMatchObject({ total: fixture.resourceCount, page: 1 });
  expect(searched.data.total).toBeGreaterThan(searched.data.pageSize);
  expect(searched.data.items).toHaveLength(searched.data.pageSize);
  expect(searched.data.items.every((item) => fixture.resourceIds.includes(item.id))).toBe(true);
  await expect(page.locator(".resource-card")).toHaveCount(searched.data.pageSize);

  const types = page.getByRole("group", { name: "资源类型", exact: true });
  const type = types.getByRole("button", { name: "学术成果", exact: true });
  const typed = await observe<ResourceList>(page, "resources.list", () => activate(type, mode), { keyword: fixture.query, type: "paper" });
  expect(typed.data.total).toBe(fixture.resourceCount);
  await expect(type).toHaveAttribute("aria-pressed", "true");
  const subjects = page.getByRole("group", { name: "学科领域", exact: true });
  const otherSubject = "哲学";
  expect(seeded.every((item) => item.subject !== otherSubject)).toBe(true);
  const empty = await observe<ResourceList>(page, "resources.list", () => activate(subjects.getByRole("button", { name: otherSubject, exact: true }), mode), { subject: otherSubject });
  expect(empty.data).toMatchObject({ total: 0, items: [] });
  await expect(page.locator(".resource-card")).toHaveCount(0);
  await expect(page.getByText("暂无匹配资源，可以换一个资源类型、学科或关键词。", { exact: true })).toBeVisible();

  const matching = await observe<ResourceList>(page, "resources.list", () => activate(subjects.getByRole("button", { name: fixture.subject, exact: true }), mode), { subject: fixture.subject });
  expect(matching.input).toMatchObject({ keyword: fixture.query, subject: fixture.subject, type: "paper", page: 1 });
  const subjectResources = seeded.filter((item) => item.subject === fixture.subject);
  expect(subjectResources.length).toBeGreaterThan(0);
  expect(subjectResources.length).toBeLessThan(fixture.resourceCount);
  expect(matching.data.total).toBe(subjectResources.length);
  expect(matching.data.items.every((item) => item.subject === fixture.subject && item.resourceType === "paper"
    && fixture.resourceIds.includes(item.id))).toBe(true);
  await expect(subjects.getByRole("button", { name: fixture.subject, exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".result-bar")).toContainText(`共找到 ${subjectResources.length} 条`);

  // Select the same published resource through the search UI even when it is on a later page.
  await search.fill(target.title);
  const selected = await observe<ResourceList>(page, "resources.list", () => activate(submit, mode), { keyword: target.title });
  const titleMatches = subjectResources.filter((item) => item.title.includes(target.title));
  expect(titleMatches.length).toBeLessThanOrEqual(selected.data.pageSize);
  expect(selected.data.total).toBe(titleMatches.length);
  expect(selected.data.items.map((item) => item.id).sort((a, b) => a - b))
    .toEqual(titleMatches.map((item) => item.id).sort((a, b) => a - b));
  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: target.title, exact: true }) });
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await expect(card).toHaveCSS("opacity", "1");
  await capture(page, mode, testInfo, `${actor}-filtered-resource`, card);
  const detail = card.getByRole("link", { name: "详情", exact: true });
  await expect(detail).toHaveAttribute("href", `/resources/db-resource-${fixture.resourceId}`);
  const browse = page.waitForResponse((response) => procedureNames(response).includes("browse.record"));
  const initial = await observe<AnnotationList>(page, "annotations.listMine", () => activate(detail, mode), { resourceId: fixture.resourceId });
  await readExportResponse(await browse, "browse.record");
  await expect(page).toHaveURL(`/resources/db-resource-${fixture.resourceId}`);
  await expect(page.getByRole("heading", { name: target.title, exact: true })).toBeVisible();
  expect(initial.data.items).toEqual([]);
  await expect(page.locator(".resource-annotation-section li")).toHaveCount(0);
  return { search: searched.data.total, unmatchedSubject: empty.data.total, filtered: matching.data.total, resourceId: fixture.resourceId };
}

for (const mode of modes) test(`SW13/14 personal classroom workflow ${mode.name}`, async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  // Import only inside the guarded test, so discovery never opens a backend/default database.
  const { createClassroomFixture } = await import("../../backend/scripts/lib/classroom-fixture.js");
  const database = await openExportDatabase();
  let fixture: ClassroomFixture | undefined;
  const contexts: BrowserContext[] = [];
  const pages: Page[] = [];
  const pageErrors: string[] = [];
  const blockedOrigins: string[] = [];
  const failedApiResponses: Array<{ status: number; procedures: string[] }> = [];
  const evidence: Array<Record<string, unknown>> = [];
  try {
    fixture = await createClassroomFixture({ sessions: 2, resourceCount: 100 });
    expect(fixture.accounts).toHaveLength(2);
    expect(new Set(fixture.accounts.map((account) => account.id)).size).toBe(2);
    expect(new Set(fixture.accounts.map((account) => account.username)).size).toBe(2);
    expect(fixture.resourceCount).toBe(100);
    expect(fixture.resourceIds).toHaveLength(100);
    const { users, resources } = database.schema;
    const accounts = await database.db.select({ id: users.id, role: users.role }).from(users)
      .where(inArray(users.id, fixture.accounts.map((account) => account.id)));
    expect(accounts).toHaveLength(2);
    expect(accounts.every((account) => account.role === "user")).toBe(true);
    const seeded = await database.db.select({ id: resources.id, title: resources.title, subject: resources.subject,
      resourceType: resources.resourceType, status: resources.status }).from(resources).where(inArray(resources.id, fixture.resourceIds));
    expect(seeded).toHaveLength(100);
    expect(seeded.every((item) => item.status === "published" && item.resourceType === "paper")).toBe(true);
    const target = seeded.find((item) => item.id === fixture!.resourceId)!;
    expect(target).toBeDefined();
    const notes = ["A", "B"].map((actor) => `Personal reading note ${actor} ${fixture!.marker.slice(-12)}`);

    for (const [index, account] of fixture.accounts.entries()) {
      const actor = index === 0 ? "account-a" : "account-b";
      const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: mode.viewport,
        isMobile: mode.isMobile, hasTouch: mode.hasTouch, deviceScaleFactor: 1, locale: "zh-CN",
        storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });
      contexts.push(context);
      // Local API traffic remains untouched; no public/external request is allowed to leave the browser.
      await context.route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
        blockedOrigins.push(new URL(route.request().url()).origin);
        await route.abort("blockedbyclient");
      });
      const page = await context.newPage();
      pages.push(page);
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("response", (response) => {
        const procedures = procedureNames(response);
        if (procedures.length && response.status() >= 400) failedApiResponses.push({ status: response.status(), procedures });
      });
      await test.step(`${actor}: real login, search/filter and private annotation`, async () => {
        await loginExportAccount(page, { ...account, role: "user" });
        const before = await statsFromUi(page, mode, 0, 0);
        const search = await searchAndOpen(page, mode, fixture!, seeded, target, testInfo, actor);
        const panel = page.locator(".resource-annotation-section");
        // B reaches the same resource after A has saved; an empty successful response proves isolation.
        await expect(panel).not.toContainText(notes[1 - index]!);
        if (index === 1) await capture(page, mode, testInfo, "account-b-cannot-see-account-a", panel);
        await panel.getByPlaceholder("记录你的阅读要点", { exact: true }).fill(notes[index]!);
        const refreshed = page.waitForResponse((response) => procedureNames(response).includes("annotations.listMine"));
        const created = await observe<{ ok: boolean; id: number }>(page, "annotations.create",
          () => activate(panel.getByRole("button", { name: "保存标注", exact: true }), mode));
        expect(created.input).toEqual({ resourceId: fixture!.resourceId, content: notes[index] });
        expect(created.data).toMatchObject({ ok: true, id: expect.any(Number) });
        const mine = await readExportResponse<AnnotationList>(await refreshed, "annotations.listMine");
        expect(mine.items).toHaveLength(1);
        expect(mine.items[0]).toMatchObject({ id: created.data.id, resourceId: fixture!.resourceId, content: notes[index] });
        await expect(panel.locator("li")).toHaveText([notes[index]!]);
        await expect(panel.getByPlaceholder("记录你的阅读要点", { exact: true })).toHaveValue("");
        await expect(page.getByText("标注已保存", { exact: true })).toBeVisible();
        evidence.push({ actor, userId: account.id, before, search, annotationId: created.data.id });
      });
    }

    expect(pages[0]!.context()).not.toBe(pages[1]!.context());
    for (const [index, page] of pages.entries()) {
      const actor = index === 0 ? "account-a" : "account-b";
      await test.step(`${actor}: persisted annotation excludes peer; personal stats survive reload`, async () => {
        const reloaded = await observe<AnnotationList>(page, "annotations.listMine", () => page.reload(), { resourceId: fixture!.resourceId });
        expect(reloaded.data.items).toHaveLength(1);
        expect(reloaded.data.items[0]).toMatchObject({ resourceId: fixture!.resourceId, content: notes[index] });
        const panel = page.locator(".resource-annotation-section");
        await expect(panel.locator("li")).toHaveText([notes[index]!]);
        await expect(panel).not.toContainText(notes[1 - index]!);
        await capture(page, mode, testInfo, `${actor}-persisted-private-annotation`, panel);
        const after = await statsFromUi(page, mode, 1, 1);
        expect(await statsFromUi(page, mode, 1, 1, true)).toEqual(after);
        await capture(page, mode, testInfo, `${actor}-personal-stats`, page.getByRole("region", { name: "个人使用统计" }));
        evidence[index]!.after = after;
        evidence[index]!.visibleAnnotationIds = reloaded.data.items.map((item) => item.id);
      });
    }

    const { userResourceAnnotations } = database.schema;
    const stored = await database.db.select({ userId: userResourceAnnotations.userId, resourceId: userResourceAnnotations.resourceId,
      content: userResourceAnnotations.content }).from(userResourceAnnotations).where(eq(userResourceAnnotations.resourceId, fixture.resourceId));
    expect(stored).toHaveLength(2);
    expect(stored).toEqual(expect.arrayContaining(fixture.accounts.map((account, index) => ({
      userId: account.id, resourceId: fixture!.resourceId, content: notes[index]
    }))));
    expect(pageErrors).toEqual([]);
    expect(failedApiResponses).toEqual([]);
    expect(blockedOrigins).toEqual([]);
    await attachJson(testInfo, "classroom-workflow", {
      mode, marker: fixture.marker, resourceCount: fixture.resourceCount, independentAccounts: 2,
      scope: "SW13/14 browser workflow companion, not a session benchmark", evidence, stored,
      pageErrors, failedApiResponses, blockedOrigins
    });
  } finally {
    try {
      for (const [index, page] of pages.entries()) {
        if (testInfo.status !== testInfo.expectedStatus && !page.isClosed()) {
          const path = testInfo.outputPath(`failure-account-${index + 1}.png`);
          await page.screenshot({ path, fullPage: false, animations: "disabled" }).then(() =>
            testInfo.attach(`failure-account-${index + 1}`, { path, contentType: "image/png" })).catch(() => undefined);
        }
      }
    } finally {
      try {
        for (const context of contexts) await context.close();
      } finally {
        try {
          if (fixture) {
            const cleanup = await fixture.cleanup();
            await attachJson(testInfo, "fixture-cleanup", cleanup);
            const { users, localUsers, resources, userResourceAnnotations, browseRecords, auditLogs, authSecurityEvents } = database.schema;
            const ids = fixture.accounts.map((account) => account.id);
            const remaining = {
              users: await database.db.select({ id: users.id }).from(users).where(inArray(users.id, ids)),
              localUsers: await database.db.select({ id: localUsers.id }).from(localUsers).where(inArray(localUsers.userId, ids)),
              resources: await database.db.select({ id: resources.id }).from(resources).where(inArray(resources.id, fixture.resourceIds)),
              annotations: await database.db.select({ id: userResourceAnnotations.id }).from(userResourceAnnotations).where(inArray(userResourceAnnotations.userId, ids)),
              browseRecords: await database.db.select({ id: browseRecords.id }).from(browseRecords).where(inArray(browseRecords.userId, ids)),
              auditLogs: await database.db.select({ id: auditLogs.id }).from(auditLogs).where(inArray(auditLogs.actorId, ids)),
              securityEvents: await database.db.select({ id: authSecurityEvents.id }).from(authSecurityEvents).where(inArray(authSecurityEvents.userId, ids))
            };
            await attachJson(testInfo, "fixture-remaining-counts",
              Object.fromEntries(Object.entries(remaining).map(([key, rows]) => [key, rows.length])));
            for (const [table, rows] of Object.entries(remaining)) expect(rows, `${table} fixture rows must be removed`).toEqual([]);
          }
        } finally { await database.pool.end(); }
      }
    }
  }
});
