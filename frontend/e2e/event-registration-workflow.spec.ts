import { expect, test as base, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AppRouter } from "../../backend/src/api/root";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount, type ExportReply
} from "./helpers/export-loop";

type Inputs = inferRouterInputs<AppRouter>;
type Outputs = inferRouterOutputs<AppRouter>;
type EnrollmentReply = Outputs["registrations"]["enroll"] & { submissionVersion: number };
type RegisterCleanup = (name: string, action: () => Promise<unknown>) => void;

const test = base.extend<{ cleanup: RegisterCleanup }>({
  cleanup: [async ({}, use, testInfo) => {
    const tasks: Array<{ name: string; action: () => Promise<unknown> }> = [];
    try {
      await use((name, action) => tasks.push({ name, action }));
    } finally {
      const results: Array<{ name: string; passed: boolean }> = [];
      for (const task of tasks.reverse()) {
        try { await task.action(); results.push({ name: task.name, passed: true }); }
        catch { results.push({ name: task.name, passed: false }); }
      }
      await testInfo.attach("owned-fixture-cleanup", { body: JSON.stringify(results), contentType: "application/json" });
      expect(results.filter((result) => !result.passed), "Every owned fixture must be cleaned up").toEqual([]);
    }
  }, { timeout: 60_000 }]
});

// Main owns the runner and existing 5190/8790 services; this file never starts services.
// Discovery cannot import a backend client or fall back to the development database.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, trace: "off", video: "off", screenshot: "off", serviceWorkers: "block" });

const original = {
  startsAt: "2031-06-17T16:15:37.000Z", endsAt: "2031-06-18T02:45:19.000Z", registrationDeadline: "2031-06-17T16:05:09.000Z"
};
const revised = {
  startsAt: "2031-06-19T18:30:47.000Z", endsAt: "2031-06-19T20:40:13.000Z", registrationDeadline: "2031-06-19T18:25:23.000Z"
};
const originalInputs = { startsAt: "2031-06-18T00:15:37", endsAt: "2031-06-18T10:45:19", registrationDeadline: "2031-06-18T00:05:09" };
const revisedInputs = { startsAt: "2031-06-20T02:30:47", endsAt: "2031-06-20T04:40:13", registrationDeadline: "2031-06-20T02:25:23" };
const scheduleLabels = {
  startsAt: "开始时间（北京时间）", endsAt: "结束时间（北京时间，可选）", registrationDeadline: "报名截止时间（北京时间）"
};
const profilePath = `/profile?tab=${encodeURIComponent("报名活动")}`;
const originalLocation = "测试图书馆一层报告厅 A；入口在东侧";
const revisedLocation = "测试图书馆二层报告厅 B；入口改为西侧";
const changeNotice = "会议改期至 2031 年 6 月 20 日，地点调整为二层报告厅 B，请按最新时间参会。";

// The export helper supplies GET callers; this POST counterpart returns only safe envelopes.
async function browserMutation<T>(page: Page, procedure: "events.create" | "registrations.enroll", input: Record<string, unknown>): Promise<ExportReply<T>> {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    if (!token) throw new Error("Owned fixture session is missing");
    const response = await fetch(`${origin}/trpc/${procedure}`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-local-auth-token": token },
      body: JSON.stringify(input)
    });
    const body = await response.json();
    return { status: response.status, data: body.result?.data,
      error: body.error ? { code: body.error.data?.code, message: body.error.message } : undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
}

async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), "Document must not overflow horizontally").toBeLessThanOrEqual(1);
  const bounds = await page.locator(".event-registration-card, .attendee-registration-row, .responsive-form-dialog, .notification-panel")
    .evaluateAll((elements) => elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: innerWidth, overflow: element.scrollWidth - element.clientWidth };
    }));
  for (const box of bounds) {
    expect(box.left).toBeGreaterThanOrEqual(-1);
    expect(box.right).toBeLessThanOrEqual(box.width + 1);
    expect(box.overflow).toBeLessThanOrEqual(1);
  }
}

async function captureMasked(page: Page, testInfo: TestInfo, name: string) {
  await page.evaluate(async () => { await document.fonts.ready; window.scrollTo({ top: 0, left: 0, behavior: "instant" }); });
  await expectFits(page);
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled",
    mask: [page.locator(".header-avatar-link, .profile-card, input[type=email], input[type=password], .toast")], maskColor: "#d9e2eb" });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

function parseDownloadedCalendar(bytes: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  expect(text.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
  expect(text.endsWith("END:VCALENDAR\r\n")).toBe(true);
  expect(text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  for (const line of text.split("\r\n")) expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
  const lines = text.replace(/\r\n[ \t]/g, "").split("\r\n");
  expect(lines.filter((line) => line === "BEGIN:VEVENT")).toHaveLength(1);
  expect(lines.filter((line) => line === "END:VEVENT")).toHaveLength(1);
  expect(lines).toContain("VERSION:2.0");
  const properties = new Map<string, string>();
  for (const line of lines.slice(lines.indexOf("BEGIN:VEVENT") + 1, lines.indexOf("END:VEVENT"))) {
    const separator = line.indexOf(":");
    expect(separator).toBeGreaterThan(0);
    const name = line.slice(0, separator);
    expect(properties.has(name), `Duplicate calendar property: ${name}`).toBe(false);
    properties.set(name, line.slice(separator + 1));
  }
  const value = (name: string) => {
    const result = properties.get(name);
    expect(result, `Missing calendar property: ${name}`).toBeDefined();
    return result!;
  };
  const decoded = (name: string) => value(name).replace(/\\([nN,;\\])/g, (_match, escape: string) => /n/i.test(escape) ? "\n" : escape);
  expect(value("STATUS")).toBe("CONFIRMED");
  expect(value("SEQUENCE")).toMatch(/^\d+$/);
  for (const field of ["DTSTAMP", "CREATED", "LAST-MODIFIED"]) expect(value(field)).toMatch(/^\d{8}T\d{6}Z$/);
  return { text, value, decoded, uid: value("UID"), sequence: Number(value("SEQUENCE")) };
}

async function downloadCalendar(page: Page, button: Locator, eventId: number, testInfo: TestInfo, name: string) {
  const responsePending = page.waitForResponse((response) => procedureNames(response).includes("events.calendar"));
  const downloadPending = page.waitForEvent("download");
  await button.click();
  const response = await responsePending;
  expect(procedureInput(response.request(), "events.calendar")).toEqual({ id: eventId });
  const payload = await readExportResponse<Outputs["events"]["calendar"]>(response, "events.calendar");
  expect(payload.mimeType).toBe("text/calendar;charset=utf-8");
  const download = await downloadPending;
  expect(download.suggestedFilename()).toBe(`academic-event-${eventId}.ics`);
  const path = testInfo.outputPath(`${name}.ics`);
  await download.saveAs(path);
  expect(await download.failure()).toBeNull();
  const parsed = parseDownloadedCalendar(await readFile(path));
  expect(parsed.text).toBe(payload.content);
  await testInfo.attach(name, { path, contentType: "text/calendar" });
  return parsed;
}

for (const scenario of [
  { width: 1440, height: 900, timezoneId: "Asia/Shanghai", capacity: 1 },
  { width: 1280, height: 800, timezoneId: "America/Los_Angeles", capacity: 0 },
  { width: 390, height: 844, timezoneId: "America/Los_Angeles", capacity: 1 }
]) {
  test(`real attendee registration, calendar, reschedule and withdrawal ${scenario.width}px`, async ({ browser, cleanup }, testInfo) => {
    test.setTimeout(180_000);
    expect(exportEnvironmentEnabled, exportEnvironmentReason).toBe(true);
    expect(Date.now(), "2031 fixture dates must remain in the future").toBeLessThan(Date.parse(original.registrationDeadline));
    const database = await openExportDatabase();
    cleanup("database pool", () => database.pool.end());
    const { db, schema } = database;
    const marker = `event-flow-${randomUUID().slice(0, 18)}`;
    const title = `${marker} 图书馆科研服务学术会议：跨学科研究方法与实践`;
    let accounts: ExportAccount[] = [];
    let eventId = 0;
    let registrationId = 0;
    let submissionVersion = 0;
    const submissionVersions: number[] = [];
    const pageErrors: string[] = [];
    const blockedOrigins = new Set<string>();
    let blockedExternalRequests = 0;

    cleanup("owned event, registrations, notices, browse and accounts", async () => {
      // Exact unique fixture title also recovers a create that committed before a lost reply.
      const ownedEvents = await db.select({ id: schema.events.id }).from(schema.events).where(eq(schema.events.title, title));
      const eventIds = ownedEvents.map((event) => event.id);
      const userIds = accounts.map((account) => account.id);
      if (eventId) expect(eventIds).toContain(eventId);
      if (eventIds.length) {
        const rows = await db.select({ userId: schema.registrations.userId }).from(schema.registrations)
          .where(inArray(schema.registrations.eventId, eventIds));
        expect(rows.every((row) => userIds.includes(row.userId)), "Never remove another user's registration").toBe(true);
      }
      await db.transaction(async (tx) => {
        if (eventIds.length && userIds.length) await tx.delete(schema.registrations)
          .where(and(inArray(schema.registrations.eventId, eventIds), inArray(schema.registrations.userId, userIds)));
        if (userIds.length) {
          await tx.delete(schema.notifications).where(inArray(schema.notifications.userId, userIds));
          await tx.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, userIds));
        }
        if (eventIds.length) await tx.delete(schema.events).where(and(inArray(schema.events.id, eventIds), eq(schema.events.title, title)));
      });
      await removeExportAccounts(database, accounts);
      expect(await db.select({ id: schema.events.id }).from(schema.events).where(eq(schema.events.title, title))).toEqual([]);
      if (eventIds.length) expect(await db.select({ id: schema.registrations.id }).from(schema.registrations)
        .where(inArray(schema.registrations.eventId, eventIds))).toEqual([]);
      if (userIds.length) {
        expect(await db.select({ id: schema.notifications.id }).from(schema.notifications).where(inArray(schema.notifications.userId, userIds))).toEqual([]);
        expect(await db.select({ id: schema.browseRecords.id }).from(schema.browseRecords).where(inArray(schema.browseRecords.userId, userIds))).toEqual([]);
      }
    });

    accounts = await createExportAccounts(database, marker);
    const adminAccount = accounts.find((account) => account.role === "admin")!;
    const attendeeAccount = accounts.find((account) => account.role === "user")!;
    const options = { baseURL: EXPORT_BASE_URL, viewport: { width: scenario.width, height: scenario.height },
      timezoneId: scenario.timezoneId, hasTouch: scenario.width === 390, isMobile: scenario.width === 390,
      locale: "zh-CN", serviceWorkers: "block" as const, storageState: { cookies: [], origins: [] } };
    const adminContext = await browser.newContext(options);
    cleanup("admin browser context", () => adminContext.close());
    const attendeeContext = await browser.newContext(options);
    cleanup("attendee browser context", () => attendeeContext.close());
    for (const context of [adminContext, attendeeContext]) {
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(20_000);
      // Only a network deny rule: every local UI/API response is served by the real service.
      await context.route((url) => ["http:", "https:"].includes(url.protocol)
        && ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
        blockedExternalRequests++;
        blockedOrigins.add(new URL(route.request().url()).origin);
        await route.abort("blockedbyclient");
      });
      context.on("page", (page) => page.on("pageerror", (error) => pageErrors.push(error.message)));
    }
    const admin = await adminContext.newPage();
    const attendee = await attendeeContext.newPage();
    const activate = (locator: Locator) => scenario.width === 390 ? locator.tap() : locator.click();
    const mine = async () => exportSuccess(await browserExportQuery<Outputs["registrations"]["listMine"]>(attendee, "registrations.listMine"));
    const ownedNotices = () => db.select().from(schema.notifications)
      .where(and(eq(schema.notifications.userId, attendeeAccount.id), eq(schema.notifications.notificationType, "event"))).orderBy(asc(schema.notifications.id));
    const storedEvent = async () => {
      const [event] = await db.select().from(schema.events).where(eq(schema.events.id, eventId));
      expect(event).toBeDefined();
      return event!;
    };
    const expectState = async (status: "pending" | "approved" | "cancelled", count: number) => {
      const rows = await db.select().from(schema.registrations).where(eq(schema.registrations.eventId, eventId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: registrationId, eventId, userId: attendeeAccount.id, status });
      expect(rows.filter((row) => row.status === "pending" || row.status === "approved")).toHaveLength(count);
      const listed = exportSuccess(await browserExportQuery<Outputs["events"]["adminList"]>(admin, "events.adminList", { keyword: title, page: 1, pageSize: 10 }));
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]).toMatchObject({ id: eventId, capacity: scenario.capacity, registrationCount: count });
      const own = await mine();
      expect(own.items).toHaveLength(1);
      expect(own.items[0]).toMatchObject({ id: registrationId, status, submissionVersion });
      const queue = exportSuccess(await browserExportQuery<Outputs["registrations"]["list"]>(admin, "registrations.list"));
      expect(queue.items.filter((row) => row.id === registrationId)).toEqual([
        expect.objectContaining({ id: registrationId, status, submissionVersion })
      ]);
      if (listed.items[0].status === "published") {
        const detail = exportSuccess(await browserExportQuery<Outputs["registrations"]["byEvent"]>(attendee, "registrations.byEvent", { id: eventId }));
        expect(detail.registration).toMatchObject({ id: registrationId, status, submissionVersion });
      }
    };
    const profileRow = () => attendee.locator(".attendee-registration-row");
    const loadProfile = async (reload = false) => {
      const pending = attendee.waitForResponse((response) => procedureNames(response).includes("registrations.listMine"));
      if (reload) await attendee.reload(); else await attendee.goto(profilePath);
      const result = await readExportResponse<Outputs["registrations"]["listMine"]>(await pending, "registrations.listMine");
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({ id: registrationId, submissionVersion });
      await expect(attendee.locator(".profile-content .panel-head h3")).toHaveText("报名活动");
      await expect(profileRow()).toHaveCount(1);
      await expectFits(attendee);
      return result.items[0];
    };
    const enroll = async (again: boolean) => {
      await activate(attendee.getByRole("button", { name: again ? "重新报名" : "立即报名", exact: true }));
      const dialog = attendee.getByRole("dialog", { name: "活动报名", exact: true });
      await dialog.getByLabel("联系邮箱（必填）", { exact: true }).fill(`${marker}@example.invalid`);
      await dialog.getByLabel("学校 / 院系（必填）", { exact: true }).fill("测试大学图书馆");
      await dialog.getByLabel("研究方向", { exact: true }).fill("跨学科研究方法");
      await dialog.getByLabel("参会说明", { exact: true }).fill("自制测试报名，不发送站外通知。");
      await dialog.getByRole("checkbox").check();
      await expectFits(attendee);
      const pending = attendee.waitForResponse((response) => procedureNames(response).includes("registrations.enroll"));
      await activate(dialog.getByRole("button", { name: "提交报名", exact: true }));
      const response = await pending;
      expect(procedureInput(response.request(), "registrations.enroll")?.id).toBe(eventId);
      const result = await readExportResponse<EnrollmentReply>(response, "registrations.enroll");
      expect(result).toMatchObject({ ok: true, status: "pending" });
      expect(Number.isSafeInteger(result.submissionVersion)).toBe(true);
      expect(result.submissionVersion).toBeGreaterThan(submissionVersion);
      if (again) expect(result.id).toBe(registrationId); else registrationId = result.id;
      submissionVersion = result.submissionVersion;
      submissionVersions.push(submissionVersion);
      await expect(dialog).toHaveCount(0);
      await expect(attendee.locator(".event-registration-card .attendee-status")).toHaveText("待审核");
      await expectState("pending", 1);
    };
    const cancelFromProfile = async () => {
      await expect(profileRow().getByRole("button", { name: "取消报名", exact: true })).toBeEnabled();
      await activate(profileRow().getByRole("button", { name: "取消报名", exact: true }));
      const dialog = attendee.getByRole("dialog", { name: "取消活动报名", exact: true });
      await expect(dialog.getByRole("button", { name: "保留报名", exact: true })).toBeFocused();
      await expectFits(attendee);
      const pending = attendee.waitForResponse((response) => procedureNames(response).includes("registrations.cancel"));
      await activate(dialog.getByRole("button", { name: "确认取消报名", exact: true }));
      const response = await pending;
      expect(procedureInput(response.request(), "registrations.cancel")).toEqual({ id: registrationId, submissionVersion });
      expect(await readExportResponse<Outputs["registrations"]["cancel"]>(response, "registrations.cancel"))
        .toMatchObject({ ok: true, id: registrationId, status: "cancelled" });
      await expect(dialog).toHaveCount(0);
      await expect(profileRow().locator(".attendee-status")).toHaveText("已取消");
      await expectState("cancelled", 0);
    };

    await test.step("Create a complete published conference through the owned admin session", async () => {
      await loginExportAccount(admin, adminAccount);
      const fixture = {
        title, eventType: "conference", subject: "交叉学科", location: originalLocation, ...original,
        organizer: "测试大学图书馆", coOrganizer: "测试跨学科研究中心", capacity: scenario.capacity,
        officialUrl: `https://example.invalid/${marker}`, noticeUrl: `https://example.invalid/${marker}/notice`,
        registrationUrl: `https://example.invalid/${marker}/register`, materialsUrl: `https://example.invalid/${marker}/materials`,
        agenda: ["00:15 开幕与研究方法交流", "09:00 跨学科成果讨论"], guests: ["测试主讲人 · 测试大学图书馆"],
        participationNotes: "面向测试参与者，报名后由活动管理员审核。", feeInfo: "免费", contactInfo: "测试活动服务台",
        sourceName: "自制活动测试材料", sourceUrl: `https://example.invalid/${marker}/source`,
        rightsNote: "仅用于隔离环境验收，不含第三方材料。", status: "published",
        description: "自制学术会议，用于验证真实报名、审核、日历、改期、站内通知与下架后的报名管理。"
      } satisfies Inputs["events"]["create"];
      eventId = exportSuccess(await browserMutation<Outputs["events"]["create"]>(admin, "events.create", fixture)).id;
      const event = await storedEvent();
      expect(event).toMatchObject({ title, status: "published", capacity: scenario.capacity, location: originalLocation });
      expect(event.metadataVerifiedAt).not.toBeNull();
      for (const field of Object.keys(original) as Array<keyof typeof original>) expect(event[field]?.toISOString()).toBe(original[field]);
    });

    const detailPath = `/events/db-event-${eventId}`;
    await test.step("Guest detail leads to login, then the real enrollment form", async () => {
      await attendee.goto(detailPath);
      await expect(attendee.getByRole("heading", { name: title, exact: true })).toBeVisible();
      await activate(attendee.getByRole("button", { name: "登录后报名", exact: true }));
      await expect(attendee).toHaveURL((url) => url.pathname === "/login" && url.searchParams.get("returnTo") === detailPath);
      await attendee.getByLabel("用户名", { exact: true }).fill(attendeeAccount.username);
      await attendee.getByPlaceholder("输入密码", { exact: true }).fill(attendeeAccount.password);
      await attendee.locator(".auth-agreement input").check();
      const pending = attendee.waitForResponse((response) => procedureNames(response).includes("localAuth.login"));
      await activate(attendee.getByRole("button", { name: "登录", exact: true }));
      const login = await pending;
      expect(new URL(login.url()).origin).toBe(EXPORT_API_ORIGIN);
      expect(login.status()).toBe(200); // Do not read or attach the token-bearing login response.
      await expect(attendee).toHaveURL(detailPath);
      expect(exportSuccess(await browserExportQuery<{ id: number; role: string }>(attendee, "auth.me")))
        .toMatchObject({ id: attendeeAccount.id, role: "user" });
      const before = exportSuccess(await browserExportQuery<Outputs["registrations"]["byEvent"]>(attendee, "registrations.byEvent", { id: eventId }));
      expect(before.registration).toBeNull();
      await enroll(false);
      expect((await mine()).items[0]).toMatchObject({ id: registrationId, status: "pending", canCancel: true });
      if (scenario.capacity === 0) {
        await expect(attendee.locator(".event-registration-card")).toContainText("名额不限");
        await expect(attendee.locator(".event-registration-card progress")).toHaveCount(0);
      } else {
        await expect(attendee.locator(".event-registration-card")).toContainText("剩余 0 个名额");
        const denied = await browserMutation<Outputs["registrations"]["enroll"]>(admin, "registrations.enroll", { id: eventId });
        expect(denied.status).toBe(409);
        expect(denied.error?.code).toBe("CONFLICT");
        await expectState("pending", 1);
      }
      await captureMasked(attendee, testInfo, `detail-${scenario.width}`);
    });

    let initialCalendar: { uid: string; sequence: number };
    await test.step("Download and parse the actual calendar bytes", async () => {
      const parsed = await downloadCalendar(attendee, attendee.getByRole("button", { name: "下载日历", exact: true }), eventId, testInfo, "initial-calendar");
      expect(parsed.value("DTSTART")).toBe("20310617T161537Z");
      expect(parsed.value("DTEND")).toBe("20310618T024519Z");
      expect(parsed.decoded("SUMMARY")).toBe(title);
      expect(parsed.decoded("LOCATION")).toBe(originalLocation);
      expect(parsed.uid).toMatch(new RegExp(`^event-${eventId}-[a-f0-9]{16}@subject-agent\\.local$`));
      initialCalendar = parsed;
    });

    await test.step("Admin UI approval reaches the reloaded attendee profile", async () => {
      await admin.goto("/admin/events");
      await activate(admin.getByRole("button", { name: /^报名管理/ }));
      const row = admin.locator(".admin-table tbody tr").filter({ has: admin.getByRole("cell", { name: title, exact: true }) });
      await expect(row).toHaveCount(1);
      const pending = admin.waitForResponse((response) => procedureNames(response).includes("registrations.approve"));
      await activate(row.getByRole("button", { name: "通过", exact: true }));
      const response = await pending;
      expect(procedureInput(response.request(), "registrations.approve")).toEqual({ id: registrationId, submissionVersion });
      expect(await readExportResponse<Outputs["registrations"]["approve"]>(response, "registrations.approve")).toMatchObject({ ok: true, id: registrationId });
      await expect(row.locator(".admin-status")).toHaveText("已通过");
      await expectFits(admin);
      await loadProfile();
      await loadProfile(true);
      await expect(profileRow().locator(".attendee-status")).toHaveText("已通过");
      await expect(profileRow().getByRole("link", { name: title, exact: true })).toHaveAttribute("href", detailPath);
      await expectState("approved", 1);
      expect((await ownedNotices()).map((notice) => notice.title)).toEqual(["活动报名已通过"]);
    });

    await test.step("Cancellation releases the seat and re-enrollment reuses the registration", async () => {
      await cancelFromProfile();
      expect((await mine()).items[0]).toMatchObject({ status: "cancelled", canCancel: false });
      await activate(profileRow().getByRole("link", { name: "查看活动与报名", exact: true }));
      await expect(attendee).toHaveURL(detailPath);
      if (scenario.capacity > 0) await expect(attendee.locator(".event-registration-card")).toContainText("剩余 1 个名额");
      await enroll(true);
      expect((await ownedNotices()).map((notice) => notice.title)).toEqual(["活动报名已通过"]);
    });

    await test.step("Admin edits exact seconds, location and change notice through the UI", async () => {
      await activate(admin.getByRole("button", { name: "活动列表", exact: true }));
      await admin.getByRole("textbox", { name: "搜索活动", exact: true }).fill(marker);
      const row = admin.locator(".admin-event-table tbody tr").filter({ hasText: title });
      await expect(row).toHaveCount(1);
      await activate(row.getByRole("button", { name: "编辑", exact: true }));
      const dialog = admin.getByRole("dialog", { name: "编辑活动", exact: true });
      for (const field of Object.keys(scheduleLabels) as Array<keyof typeof scheduleLabels>) {
        const input = dialog.getByLabel(scheduleLabels[field], { exact: true });
        await expect(input).toHaveAttribute("step", "1");
        await expect(input).toHaveValue(originalInputs[field]);
        await input.fill(revisedInputs[field]);
      }
      await dialog.getByLabel("地点", { exact: true }).fill(revisedLocation);
      await dialog.getByLabel("变更或取消通知", { exact: true }).fill(changeNotice);
      await expectFits(admin);
      const pending = admin.waitForResponse((response) => procedureNames(response).includes("events.update"));
      await activate(dialog.getByRole("button", { name: "保存修改", exact: true }));
      const response = await pending;
      expect(procedureInput(response.request(), "events.update")).toMatchObject({ id: eventId, ...revised, location: revisedLocation, changeNotice });
      expect(await readExportResponse<Outputs["events"]["update"]>(response, "events.update")).toMatchObject({ ok: true, id: eventId });
      await expect(dialog).toHaveCount(0);
      const event = await storedEvent();
      for (const field of Object.keys(revised) as Array<keyof typeof revised>) expect(event[field]?.toISOString()).toBe(revised[field]);
      expect(event).toMatchObject({ status: "published", location: revisedLocation, changeNotice });
      await activate(row.getByRole("button", { name: "编辑", exact: true }));
      for (const field of Object.keys(scheduleLabels) as Array<keyof typeof scheduleLabels>) {
        await expect(dialog.getByLabel(scheduleLabels[field], { exact: true })).toHaveValue(revisedInputs[field]);
      }
      await activate(dialog.getByRole("button", { name: "取消", exact: true }));
    });

    await test.step("Event notification opens the registration tab with changed times and calendar", async () => {
      const notices = await ownedNotices();
      expect(notices.map((notice) => notice.title)).toEqual(["活动报名已通过", "已报名活动信息变更"]);
      const changed = notices[1]!;
      expect(changed.content).toContain("2031/06/20 02:30");
      expect(changed.content).toContain(revisedLocation);
      expect(changed.content).toContain(changeNotice);
      const notificationsPending = attendee.waitForResponse((response) => procedureNames(response).includes("notifications.listMine"));
      await attendee.goto(detailPath);
      await readExportResponse<Outputs["notifications"]["listMine"]>(await notificationsPending, "notifications.listMine");
      await activate(attendee.getByRole("button", { name: /^站内通知，/ }));
      const panel = attendee.locator(".notification-panel");
      await expectFits(attendee);
      const readPending = attendee.waitForResponse((response) => procedureNames(response).includes("notifications.markRead"));
      await activate(panel.getByRole("button", { name: /已报名活动信息变更/ }));
      const response = await readPending;
      expect(procedureInput(response.request(), "notifications.markRead")).toEqual({ id: changed.id });
      await readExportResponse<Outputs["notifications"]["markRead"]>(response, "notifications.markRead");
      await expect(attendee).toHaveURL((url) => url.pathname === "/profile" && url.searchParams.get("tab") === "报名活动");
      await expect(attendee.locator(".profile-content .panel-head h3")).toHaveText("报名活动");
      await expect(profileRow()).toHaveCount(1);
      await expect(profileRow().locator(".attendee-status")).toHaveText("待审核");
      await expect(profileRow().locator("dl > div").filter({ has: attendee.getByText("活动时间（北京时间）", { exact: true }) }).locator("dd"))
        .toHaveText("2031/06/20 02:30 至 2031/06/20 04:40");
      await expect(profileRow().locator("dl > div").filter({ has: attendee.getByText("报名截止（北京时间）", { exact: true }) }).locator("dd"))
        .toHaveText("2031/06/20 02:25");
      await expect(profileRow()).toContainText(revisedLocation);
      await expect(profileRow().locator(".attendee-change-notice")).toContainText(changeNotice);
      expect((await mine()).items[0]).toMatchObject({ eventStartsAt: revised.startsAt, eventEndsAt: revised.endsAt,
        eventRegistrationDeadline: revised.registrationDeadline, eventLocation: revisedLocation, eventChangeNotice: changeNotice });
      expect((await ownedNotices()).find((notice) => notice.id === changed.id)?.read).toBe(true);
      const parsed = await downloadCalendar(attendee, profileRow().getByRole("button", { name: "下载日历", exact: true }), eventId, testInfo, "revised-calendar");
      expect(parsed.uid).toBe(initialCalendar!.uid);
      expect(parsed.sequence).toBeGreaterThan(initialCalendar!.sequence);
      expect(parsed.value("DTSTART")).toBe("20310619T183047Z");
      expect(parsed.value("DTEND")).toBe("20310619T204013Z");
      expect(parsed.decoded("LOCATION")).toBe(revisedLocation);
      expect(parsed.decoded("DESCRIPTION")).toContain(changeNotice);
      await captureMasked(attendee, testInfo, `profile-${scenario.width}`);
    });

    await test.step("Archiving hides private metadata and calendar while cancellation remains available", async () => {
      const row = admin.locator(".admin-event-table tbody tr").filter({ hasText: title });
      await activate(row.getByRole("button", { name: "归档", exact: true }));
      const pending = admin.waitForResponse((response) => procedureNames(response).includes("events.remove"));
      await activate(admin.getByRole("alertdialog", { name: "归档活动", exact: true }).getByRole("button", { name: "归档", exact: true }));
      const response = await pending;
      expect(procedureInput(response.request(), "events.remove")).toEqual({ id: eventId });
      expect(await readExportResponse<Outputs["events"]["remove"]>(response, "events.remove")).toMatchObject({ ok: true, id: eventId });
      await expect(row.locator(".admin-status")).toHaveText("已归档");
      await expectState("pending", 1);
      expect((await storedEvent()).status).toBe("archived");
      const item = await loadProfile(true);
      expect(item).toMatchObject({ id: registrationId, status: "pending", eventStatus: "archived", canCancel: true,
        eventStartsAt: null, eventEndsAt: null, eventLocation: null, eventRegistrationDeadline: null, eventChangeNotice: null });
      expect(item.eventTitle).not.toBe(title);
      await expect(profileRow()).toContainText("活动当前未公开");
      await expect(profileRow().locator(".attendee-status")).toHaveText("待审核");
      await expect(profileRow().locator("a")).toHaveCount(0);
      await expect(profileRow().getByRole("button", { name: "下载日历", exact: true })).toHaveCount(0);
      await expect(profileRow().locator(".attendee-change-notice")).toHaveCount(0);
      await expect(profileRow().locator("dl > div")).toHaveCount(1);
      for (const hidden of [title, originalLocation, revisedLocation, changeNotice, "2031/06/20"]) await expect(profileRow()).not.toContainText(hidden);
      await expect(profileRow().getByRole("button", { name: "取消报名", exact: true })).toBeEnabled();
      for (const procedure of ["events.calendar", "events.byId"] as const) {
        const denied = await browserExportQuery(attendee, procedure, { id: eventId });
        expect(denied.status).toBe(404);
        expect(denied.error?.code).toBe("NOT_FOUND");
        expect(denied.data).toBeUndefined();
      }
      await captureMasked(attendee, testInfo, `archived-profile-${scenario.width}`);
      await cancelFromProfile();
      const cancelled = await loadProfile(true);
      expect(cancelled).toMatchObject({ id: registrationId, status: "cancelled", eventStatus: "archived", canCancel: false });
      await expect(profileRow().getByRole("button", { name: "取消报名", exact: true })).toHaveCount(0);
      await expect(profileRow().locator("a")).toHaveCount(0);
    });

    await test.step("Verify audit transitions, notifications, browse record and final capacity", async () => {
      await expectState("cancelled", 0);
      const notices = await ownedNotices();
      expect(notices.map((notice) => notice.title)).toEqual(["活动报名已通过", "已报名活动信息变更", "已报名活动已下架"]);
      expect(notices[2]!.content).toContain("报名记录保留");
      const audits = await db.select().from(schema.auditLogs).where(and(
        inArray(schema.auditLogs.actorId, accounts.map((account) => account.id)),
        or(and(eq(schema.auditLogs.targetType, "event"), eq(schema.auditLogs.targetId, String(eventId))),
          and(eq(schema.auditLogs.targetType, "registration"), eq(schema.auditLogs.targetId, String(registrationId))))
      )).orderBy(asc(schema.auditLogs.id));
      expect(audits.map((audit) => audit.action)).toEqual([
        "event.create", "registration.enroll", "registration.approve", "registration.cancel",
        "registration.reactivate", "event.update", "event.archive", "registration.cancel"
      ]);
      expect(submissionVersions).toEqual(audits
        .filter((audit) => audit.action === "registration.enroll" || audit.action === "registration.reactivate")
        .map((audit) => audit.id));
      for (const audit of audits) {
        const byAdmin = audit.targetType === "event" || audit.action === "registration.approve";
        expect(audit).toMatchObject({ actorId: byAdmin ? adminAccount.id : attendeeAccount.id,
          actorRole: byAdmin ? "admin" : "user", outcome: "success" });
        expect(audit.requestId).toBeTruthy();
      }
      const transitions = audits.filter((audit) => audit.targetType === "registration");
      const statuses = [[null, "pending"], ["pending", "approved"], ["approved", "cancelled"], ["cancelled", "pending"], ["pending", "cancelled"]];
      for (const [index, audit] of transitions.entries()) {
        if (statuses[index]![0] === null) expect(audit.beforeValue).toBeNull();
        else expect(audit.beforeValue).toMatchObject({ eventId, status: statuses[index]![0] });
        expect(audit.afterValue).toMatchObject({ eventId, status: statuses[index]![1] });
      }
      expect(audits.find((audit) => audit.action === "event.update")?.afterValue).toMatchObject({ ...revised, location: revisedLocation, changeNotice });
      expect(audits.find((audit) => audit.action === "event.archive")?.afterValue).toMatchObject({ status: "archived" });
      const browse = await db.select({ itemId: schema.browseRecords.itemId }).from(schema.browseRecords).where(and(
        eq(schema.browseRecords.userId, attendeeAccount.id), eq(schema.browseRecords.module, "学术活动"),
        eq(schema.browseRecords.itemId, `db-event-${eventId}`)
      ));
      expect(browse).toHaveLength(1);
      await expectFits(admin);
      await expectFits(attendee);
      expect(pageErrors).toEqual([]);
      await testInfo.attach("registration-workflow-evidence", { contentType: "application/json", body: JSON.stringify({
        viewport: scenario.width, timezoneId: scenario.timezoneId, capacity: scenario.capacity,
        finalActiveRegistrations: 0, registrationRows: 1, submissionVersions, auditActions: audits.map((audit) => audit.action),
        notificationTitles: notices.map((notice) => notice.title), pageErrors,
        blockedExternalRequests, blockedExternalOrigins: [...blockedOrigins]
      }) });
    });
  });
}
