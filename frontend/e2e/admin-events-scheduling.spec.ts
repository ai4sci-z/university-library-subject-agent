import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { QueryClient } from "@tanstack/react-query";

declare global {
  interface Window { eventTestClient: QueryClient }
}

// Mount the real component and tRPC client entirely in memory; no services or DB.
let script: string;
let styles: string;
test.beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `import { createRoot } from "react-dom/client";
        import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
        import { AdminEvents } from "./src/pages/admin/AdminEvents";
        const client = new QueryClient();
        window.eventTestClient = client;
        createRoot(document.getElementById("root")).render(
          <QueryClientProvider client={client}><AdminEvents /></QueryClientProvider>);`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "tsx"
    },
    tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    bundle: true, write: false, format: "iife", jsx: "automatic",
    define: { "import.meta.env": JSON.stringify({ PROD: true }), "process.env.NODE_ENV": '"test"' }
  });
  script = result.outputFiles[0].text;
  styles = await readFile(new URL("../src/styles/static-prototype.css", import.meta.url), "utf8")
    + await readFile(new URL("../src/styles/responsive-form-dialog.css", import.meta.url), "utf8");
});

const schedule = {
  startsAt: "2032-02-28T16:15:37.000Z",
  endsAt: "2032-02-29T02:45:19.000Z",
  registrationDeadline: "2032-02-28T16:05:09.000Z"
};
const inputs = {
  startsAt: "2032-02-29T00:15:37",
  endsAt: "2032-02-29T10:45:19",
  registrationDeadline: "2032-02-29T00:05:09"
};
const labels = {
  startsAt: "开始时间（北京时间）",
  endsAt: "结束时间（北京时间，可选）",
  registrationDeadline: "报名截止时间（北京时间）"
};
const typeFields = {
  conference: {},
  competition: { competitionTracks: ["Track"], eligibility: "Eligibility", teamRules: "Team rules", competitionSchedule: ["Schedule"], submissionRequirements: "Submission", judgingCriteria: ["Criteria"], awards: ["Award"], appealProcess: "Appeal" },
  salon: { salonTheme: "Theme", salonFacilitators: ["Facilitator"], salonCapacityNote: "Capacity", salonDiscussionRules: ["Rule"], salonPreReadingItems: [{ title: "Reading", sourceName: "Source", officialUrl: "https://example.edu/reading", access: "open" }], salonDiscussionPrompts: ["Prompt"], salonExchangeRecordSummary: "Summary", salonExchangeRecordUrl: "https://example.edu/record" },
  forum: { forumTheme: "Theme", forumKeynote: "Keynote", forumModerators: ["Moderator"], forumSpeakers: [{ name: "Speaker", institution: "University", role: "Keynote" }], forumSessions: [{ title: "Session", kind: "main", moderator: "Moderator", startsAt: "09:30", topics: ["Topic"] }], forumAudience: "Audience", forumCapacityNote: "Capacity", forumRegistrationNotes: "Registration", forumInteractionRules: ["Rule"], forumResourceLinks: [{ title: "Resource", kind: "material", officialUrl: "https://example.edu/resource", access: "open" }], forumOutcomeSummary: "Outcome" },
  seminar: { seminarResearchQuestions: ["Question"], seminarParticipationMode: "application", seminarParticipantCriteria: "Criteria", seminarContributors: [{ name: "Speaker", institution: "University", role: "presenter" }], seminarPreReadingItems: [{ title: "Reading", sourceName: "Source", officialLandingUrl: "https://example.edu/reading", access: "open" }], seminarAgendaItems: [{ title: "Agenda", phase: "presentation", lead: "Speaker", startsAt: "2032-02-29T00:15:37+08:00", durationMinutes: 20 }], seminarDiscussionRules: ["Rule"], seminarDocumentationPolicy: "Policy", seminarMinutesSummary: "Summary", seminarMinutesUrl: "https://example.edu/minutes", seminarConsensusItems: [{ kind: "follow_up", statement: "Follow up", owner: "Owner" }] },
  workshop: { workshopLearningObjectives: ["Objective"], workshopAudienceLevel: "advanced", workshopPrerequisites: "Prerequisites", workshopInstructors: [{ name: "Teacher", institution: "University", role: "instructor", expertise: "Expertise" }], workshopSetupItems: [{ name: "Setup", kind: "software", requirement: "required", platforms: ["web"], setupUrl: "https://example.edu/setup", note: "Note" }], workshopHandsOnTasks: [{ title: "Task", mode: "guided", durationMinutes: 20, expectedOutput: "Output" }], workshopMaterials: [{ title: "Material", kind: "lesson", officialUrl: "https://example.edu/material", access: "open" }], workshopExpectedOutputs: ["Output"], workshopOutcomeSummary: "Summary", workshopOutcomeUrl: "https://example.edu/outcome" }
};

async function mount(page: Page, overrides: Record<string, unknown> = {}, registrationSeed: Array<Record<string, unknown>> = []) {
  const writes: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const registrations = registrationSeed.map((row) => ({ ...row }));
  const rows = Object.entries(typeFields).map(([eventType, fields], index) => ({
    id: index + 1, title: `Schedule ${eventType}`, eventType, subject: "交叉学科", status: "draft",
    ...schedule, location: "Library", organizer: "University", coOrganizer: "Library",
    capacity: 20, registrationCount: 2, officialUrl: "https://example.edu/event",
    noticeUrl: "https://example.edu/notice", registrationUrl: "https://example.edu/register",
    description: "Description", participationNotes: "Participation", agenda: ["Agenda"], guests: ["Guest"],
    feeInfo: "Free", contactInfo: "library@example.edu", changeNotice: "Existing notice",
    sourceName: "Source", sourceUrl: "https://example.edu/source", rightsNote: "Rights",
    ...fields, ...overrides
  }));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/trpc/")) {
      const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1]).split(",");
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      const responses = procedures.map((procedure, index) => {
        if (procedure === "events.adminList") return { items: rows, total: rows.length };
        if (procedure === "registrations.list") return { items: registrations };
        if (procedure === "registrations.approve" || procedure === "registrations.reject") {
          const input = body[index] as Record<string, unknown>;
          writes.push({ procedure, input });
          const row = registrations.find((item) => item.id === input.id);
          if (row) {
            Object.assign(row, {
              status: procedure === "registrations.approve" ? "approved" : "rejected",
              reviewNote: input.reason ?? null,
              reviewedAt: "2032-02-01T00:00:00.000Z"
            });
          }
          return { ok: true, id: input.id };
        }
        if (["events.update", "events.create", "events.remove"].includes(procedure)) {
          const input = body[index];
          writes.push({ procedure, input });
          const row = rows.find((item) => item.id === input.id);
          if (row) Object.assign(row, procedure === "events.remove" ? { status: "archived" } : input);
          return { id: input.id ?? 7 };
        }
        throw new Error(`Unexpected API call: ${procedure}`);
      });
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(responses.map((data) => ({ result: { data } }))) });
    } else if (url.pathname === "/admin/events") {
      await route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width, initial-scale=1"><body><main id="root" class="admin-main"></main></body></html>' });
    } else await route.abort();
  });
  await page.goto("https://admin-events.test/admin/events");
  await page.addStyleTag({ content: styles });
  await page.addScriptTag({ content: script });
  await expect(page.getByRole("heading", { name: "学术活动管理" })).toBeVisible();
  return writes;
}

async function edit(page: Page, eventType = "conference") {
  await page.locator("tbody tr").filter({ hasText: `Schedule ${eventType}` }).getByRole("button", { name: "编辑", exact: true }).click();
  return page.getByRole("dialog", { name: "编辑活动", exact: true });
}

for (const timezoneId of ["UTC", "Asia/Shanghai", "America/Los_Angeles", "Pacific/Kiritimati"]) {
  test.describe(timezoneId, () => {
    test.use({ timezoneId });
    test("title-only edits preserve exact seconds and all six types' fields", async ({ page }) => {
      const writes = await mount(page);
      for (const [eventType, fields] of Object.entries(typeFields)) {
        const dialog = await edit(page, eventType);
        await dialog.getByLabel("活动名称", { exact: true }).fill(`Revised ${eventType}`);
        await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
        await expect(dialog).toBeHidden();
        expect(writes.at(-1)?.input).toMatchObject({ ...schedule, eventType, ...fields, changeNotice: "Existing notice" });
        const row = page.locator("tbody tr").filter({ hasText: `Revised ${eventType}` });
        for (const value of Object.values(inputs)) await expect(row).toContainText(value.replace("T", " "));
        await expect(row).toContainText("北京时间");
      }
    });

    test("edited clocks and creation use UTC+08:00 even inside foreign DST gaps", async ({ page }) => {
      const writes = await mount(page);
      const dialog = await edit(page);
      const revised = { startsAt: "2032-03-14T02:30:47", endsAt: "2032-03-14T04:40:13", registrationDeadline: "2032-03-14T02:25:23" };
      for (const field of Object.keys(labels) as Array<keyof typeof labels>) {
        await expect(dialog.getByLabel(labels[field], { exact: true })).toHaveValue(inputs[field]);
        await dialog.getByLabel(labels[field], { exact: true }).fill(revised[field]);
      }
      await dialog.getByLabel("变更或取消通知", { exact: true }).fill("Updated time");
      await expect(dialog.getByText(/待审核、已通过的报名者/)).toBeVisible();
      await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
      await expect(dialog).toBeHidden();
      const expected = { startsAt: "2032-03-13T18:30:47.000Z", endsAt: "2032-03-13T20:40:13.000Z", registrationDeadline: "2032-03-13T18:25:23.000Z" };
      expect(writes.at(-1)?.input).toMatchObject({ ...expected, changeNotice: "Updated time" });

      await page.getByRole("button", { name: "+ 添加活动" }).click();
      const create = page.getByRole("dialog", { name: "添加活动", exact: true });
      await create.getByRole("combobox", { name: "类型", exact: true }).selectOption("conference");
      for (const field of Object.keys(labels) as Array<keyof typeof labels>) await create.getByLabel(labels[field], { exact: true }).fill(revised[field]);
      for (const control of await create.locator("input[required]:not([type=datetime-local]), textarea[required]").all()) {
        await control.fill(await control.getAttribute("type") === "url" ? "https://example.edu/event" : "Fixture");
      }
      await create.getByRole("button", { name: "保存并发布", exact: true }).click();
      await expect(create).toBeHidden();
      expect(writes.at(-1)).toMatchObject({ procedure: "events.create", input: expected });
    });
  });
}

test("inline required/order errors prevent writes, recover, and reset between editors", async ({ page }) => {
  const writes = await mount(page);
  const dialog = await edit(page);
  const start = dialog.getByLabel(labels.startsAt, { exact: true });
  const end = dialog.getByLabel(labels.endsAt, { exact: true });
  const deadline = dialog.getByLabel(labels.registrationDeadline, { exact: true });
  await end.fill("2032-02-29T00:15:36");
  await deadline.fill("2032-02-29T00:15:38");
  await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(end).toHaveAttribute("aria-invalid", "true");
  await expect(deadline).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("alert")).toContainText(["结束时间不能早于开始时间", "报名截止时间不能晚于活动开始时间"]);
  expect(writes).toHaveLength(0);
  await start.fill("2032-02-29T00:15:38");
  await expect(deadline).toHaveAttribute("aria-invalid", "false");
  await end.fill("2032-02-29T00:15:38");
  await start.fill("");
  await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(start).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveText("请填写开始时间（北京时间）。");
  expect(writes).toHaveLength(0);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await edit(page);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await end.fill(inputs.startsAt);
  await deadline.fill(inputs.startsAt);
  await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writes[0].input).toMatchObject({ ...schedule, endsAt: schedule.startsAt, registrationDeadline: schedule.startsAt });
});

test("unset ends remain unset and seconds controls fit a narrow dialog", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const writes = await mount(page, { endsAt: null });
  const dialog = await edit(page);
  await expect(dialog.getByLabel(labels.endsAt, { exact: true })).toHaveValue("");
  for (const label of Object.values(labels)) {
    const input = dialog.getByLabel(label, { exact: true });
    await input.scrollIntoViewIfNeeded();
    await expect(input).toHaveAttribute("type", "datetime-local");
    await expect(input).toHaveAttribute("step", "1");
    const geometry = await input.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const parent = element.closest("label")!.getBoundingClientRect();
      const body = element.closest(".responsive-form-dialog__body")!;
      return { left: rect.left - parent.left, right: rect.right - parent.right, height: rect.height, overflow: body.scrollWidth - body.clientWidth };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(-1);
    expect(geometry.right).toBeLessThanOrEqual(1);
    expect(geometry.height).toBeGreaterThanOrEqual(44);
    expect(geometry.overflow).toBeLessThanOrEqual(1);
  }
  const screenshot = testInfo.outputPath("narrow-scheduling-controls.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("narrow-scheduling-controls", { path: screenshot, contentType: "image/png" });
  await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writes[0].input).toMatchObject({ ...schedule, endsAt: null });
});

test("saving, archiving and restoring invalidate previously cached detail, registration and notification views", async ({ page }) => {
  await mount(page);
  const keys = ["event-detail", "event-registration", "my-registrations", "my-notifications"];
  const seed = () => page.evaluate((keys) => {
    for (const key of keys) window.eventTestClient.setQueryData([key, 1], { title: "Previously cached event" });
  }, keys);
  const expectInvalidated = () => expect.poll(() => page.evaluate((keys) => keys.map((key) =>
    window.eventTestClient.getQueryState([key, 1])?.isInvalidated), keys)).toEqual(keys.map(() => true));

  await seed();
  const dialog = await edit(page);
  await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expectInvalidated();

  await seed();
  const row = page.locator("tbody tr").filter({ hasText: "Schedule conference" });
  await row.getByRole("button", { name: "归档", exact: true }).click();
  await page.getByRole("alertdialog", { name: "归档活动" }).getByRole("button", { name: "归档", exact: true }).click();
  await expect(row.getByRole("button", { name: "恢复发布", exact: true })).toBeVisible();
  await expectInvalidated();

  await seed();
  await row.getByRole("button", { name: "恢复发布", exact: true }).click();
  await expect(row.getByRole("button", { name: "归档", exact: true })).toBeVisible();
  await expectInvalidated();
});

test("registration rejection requires and persists a reason", async ({ page }) => {
  const writes = await mount(page, {}, [{
    id: 101, eventId: 1, eventTitle: "Registration fixture", userId: 91,
    userName: "申请人", userEmail: "applicant@example.edu", note: "参加说明",
    status: "pending", reviewNote: null, reviewedAt: null,
    submissionVersion: 7, createdAt: "2032-01-01T00:00:00.000Z"
  }]);
  await page.getByRole("button", { name: /报名管理/ }).click();
  const row = page.locator("tbody tr").filter({ hasText: "Registration fixture" });
  await row.getByRole("button", { name: "驳回", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "填写报名驳回原因", exact: true });
  await expect(dialog.locator("textarea")).toHaveAttribute("maxlength", "500");
  await expect(dialog.getByRole("button", { name: "确认驳回", exact: true })).toBeDisabled();
  await dialog.locator("textarea").fill("报名说明不足，请补充参加方式。");
  await expect(dialog.getByRole("button", { name: "确认驳回", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "确认驳回", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toContainEqual({
    procedure: "registrations.reject",
    input: { id: 101, submissionVersion: 7, reason: "报名说明不足，请补充参加方式。" }
  });
  await expect(row).toContainText("已驳回");
  await expect(row).toContainText("报名说明不足，请补充参加方式。");
});
