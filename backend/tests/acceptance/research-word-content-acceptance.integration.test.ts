import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import yauzl from "yauzl";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL && process.env.RUN_WORD_CONTENT_ACCEPTANCE === "1";
const expectMissingFont = process.env.WORD_EXPECT_RENDER_FAILURE === "word_render_cjk_font_missing";

async function documentXml(bytes: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, archive) => {
      if (error || !archive) return reject(error ?? new Error("missing DOCX archive"));
      archive.on("error", reject);
      archive.on("end", () => reject(new Error("missing document.xml")));
      archive.on("entry", (entry) => {
        if (entry.fileName !== "word/document.xml") return archive.readEntry();
        archive.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError ?? new Error("missing document stream"));
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => { archive.close(); resolve(Buffer.concat(chunks).toString("utf8")); });
        });
      });
      archive.readEntry();
    });
  });
}

// Manual, exclusive 3307 + 5190/8790 acceptance: the API must use the same
// mkdtemp object root. No daily accounts, model providers or render substitutes.
test(expectMissingFont ? "SW25 browser rejects missing CJK render dependency and excess structure without publishing artifacts"
  : "SW25 real Word gates, exact-version browser downloads and controlled structure-budget rejection", { skip: !enabled, timeout: 420_000 }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  assert.equal(process.env.E2E_BASE_URL, "http://127.0.0.1:5190");
  const objectRoot = process.env.RESEARCH_OBJECT_STORE_DIR;
  assert.ok(objectRoot && basename(objectRoot).startsWith("sw25-word-acceptance-"), "an explicit mkdtemp object root is required");
  assert.ok((await realpath(objectRoot)).startsWith(`${await realpath(tmpdir())}/`));
  const evidenceRoot = await mkdtemp(join(tmpdir(), "sw25-word-evidence-"));
  const [{ db, pool }, schema, { eq, inArray, and, like, sql }, { appRouter }, worker, { LocalResearchObjectStore }, { chromium, expect }] = await Promise.all([
    import("../../src/db/client.ts"), import("../../src/db/schema.ts"), import("drizzle-orm"), import("../../src/api/root.ts"),
    import("../../src/lib/research-word-worker.ts"), import("../../src/lib/research-object-store.ts"), import("@playwright/test")
  ]);
  let userId = 0, projectId = 0, manuscriptId = 0;
  const evidence: Record<string, unknown> = { syntheticOnly: true, expectedRenderFailure: expectMissingFont };
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    try {
      if (projectId) await db.delete(schema.auditLogs).where(and(
        like(schema.auditLogs.action, "research_word.%"),
        eq(sql<number>`JSON_EXTRACT(${schema.auditLogs.afterValue}, '$.projectId')`, projectId)
      ));
      if (manuscriptId) {
        await db.delete(schema.researchWordArtifactVersions).where(eq(schema.researchWordArtifactVersions.manuscriptId, manuscriptId));
        await db.delete(schema.researchWordJobs).where(eq(schema.researchWordJobs.manuscriptId, manuscriptId));
        await db.delete(schema.researchWordArtifacts).where(eq(schema.researchWordArtifacts.manuscriptId, manuscriptId));
        await db.delete(schema.manuscriptSections).where(eq(schema.manuscriptSections.manuscriptId, manuscriptId));
        await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(eq(schema.researchManuscripts.id, manuscriptId));
        await db.update(schema.manuscriptRevisions).set({ parentRevisionId: null }).where(eq(schema.manuscriptRevisions.manuscriptId, manuscriptId));
        await db.delete(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.manuscriptId, manuscriptId));
        await db.delete(schema.researchManuscripts).where(eq(schema.researchManuscripts.id, manuscriptId));
      }
      if (projectId) {
        await db.delete(schema.projectMembers).where(eq(schema.projectMembers.projectId, projectId));
        await db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId));
      }
      if (userId) {
        await db.delete(schema.auditLogs).where(eq(schema.auditLogs.actorId, userId));
        for (const table of [schema.authVerificationTokens, schema.authSecurityEvents, schema.browseRecords, schema.localUsers]) {
          await db.delete(table).where(eq(table.userId, userId));
        }
        await db.delete(schema.users).where(eq(schema.users.id, userId));
        assert.equal((await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId))).length, 0);
      }
      for (const table of [schema.researchWordJobs, schema.researchWordArtifacts, schema.researchWordArtifactVersions,
        schema.manuscriptSections, schema.manuscriptRevisions]) {
        if (manuscriptId) assert.equal((await db.select({ id: table.id }).from(table).where(eq(table.manuscriptId, manuscriptId))).length, 0);
      }
      if (projectId) assert.equal((await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects).where(eq(schema.researchProjects.id, projectId))).length, 0);
      evidence.cleanupVerified = true;
    } finally {
      await pool.end();
      await rm(objectRoot, { recursive: true, force: true });
      await writeFile(join(evidenceRoot, "result.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    }
  });
  assert.equal((await db.select({ id: schema.researchWordJobs.id }).from(schema.researchWordJobs)
    .where(inArray(schema.researchWordJobs.status, ["queued", "running"]))).length, 0, "do not claim another task's Word jobs");

  const username = `sw25-${randomUUID()}`, password = randomBytes(24).toString("base64url"), salt = randomBytes(16).toString("hex");
  const [inserted] = await db.insert(schema.users).values({ name: "SW25 Word acceptance", role: "user", email: `${username}@example.invalid` });
  userId = Number(inserted.insertId);
  await db.insert(schema.localUsers).values({ userId, username, displayName: "SW25 Word acceptance", role: "user", email: `${username}@example.invalid`,
    passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}`, status: "active", emailVerifiedAt: new Date(), sessionVersion: 1 });
  const caller = appRouter.createCaller({ user: { id: userId, name: "SW25 Word acceptance", role: "user" }, authMethod: "local" });
  const title = `SW25-${randomUUID()}`;
  projectId = (await caller.researchProjects.create({ title })).id;
  const initial = await caller.researchManuscripts.create({ projectId, title: "SW25 version download" });
  manuscriptId = initial.id;
  const paragraphs = Array.from({ length: 501 }, (_, index) => `BODY_${index}_END`);
  const items = Array.from({ length: 201 }, (_, index) => `${index + 3}. ITEM_${index}_END`);
  const oldBody = `${paragraphs.join("\n\n")}\n\n${items.join("\n")}\n\n1. RESTART_A\n2. RESTART_B`;
  const previous = await caller.researchManuscripts.commitRevision({ projectId, manuscriptId, manuscriptVersion: initial.version,
    baseRevisionId: initial.revisionId, idempotencyKey: randomUUID(), sections: [{ sectionKey: "section_old", heading: "Body", level: 1, content: oldBody }] });
  const current = await caller.researchManuscripts.commitRevision({ projectId, manuscriptId, manuscriptVersion: previous.version,
    baseRevisionId: previous.revisionId, idempotencyKey: randomUUID(), sections: [{ sectionKey: "section_new", heading: "Revised body", level: 1, content: "CURRENT_REVISION_ONLY" }] });
  const oldRead = await caller.researchManuscripts.revisionById({ projectId, manuscriptId, revisionId: previous.revisionId });
  assert.equal(oldRead.sections[0]!.content, oldBody, "revision reads must retain the complete body");
  const legacy = await caller.researchWordArtifacts.createExport({ projectId, manuscriptId, revisionId: previous.revisionId, requestKey: randomUUID() });
  await db.update(schema.researchWordJobs).set({ generatorVersion: "ooxml-academic-v1", inputHash: createHash("sha256").update(`legacy-${randomUUID()}`).digest("hex") })
    .where(eq(schema.researchWordJobs.publicId, legacy.item.publicId));
  const runOne = () => worker.runOneResearchWordJob({ owner: "sw25-content-acceptance", objectStore: new LocalResearchObjectStore(objectRoot), config: worker.loadResearchWordWorkerConfig() });
  assert.equal(await runOne(), "idle", "an old generator job must fail before rendering");
  const legacyJob = (await caller.researchWordArtifacts.byJobId({ projectId, jobPublicId: legacy.item.publicId })).item;
  assert.equal(legacyJob.status, "failed");
  assert.equal(legacyJob.failure?.code, "word_toolchain_changed");
  const exported = await caller.researchWordArtifacts.createExport({ projectId, manuscriptId, revisionId: previous.revisionId, requestKey: randomUUID() });
  const firstResult = await runOne();
  const firstJob = (await caller.researchWordArtifacts.byJobId({ projectId, jobPublicId: exported.item.publicId })).item;
  assert.equal(firstResult, expectMissingFont ? "failed" : "completed", JSON.stringify(firstJob.failure));
  if (expectMissingFont) assert.equal(firstJob.failure?.code, "word_render_cjk_font_missing");

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  const blockedUrls: string[] = [];
  const externalResponses: string[] = [];
  context.on("response", (response) => {
    const url = new URL(response.url());
    if (!["127.0.0.1", "localhost"].includes(url.hostname) || !["5190", "8790"].includes(url.port)) externalResponses.push(url.origin);
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (["127.0.0.1", "localhost"].includes(url.hostname) && ["5190", "8790"].includes(url.port)) return route.continue();
    blockedUrls.push(`${url.origin}${url.pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto("/login?role=user");
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill(password);
  await page.getByLabel("保持登录").check();
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/, { timeout: 20_000 });
  await page.goto(`/research/${projectId}`);
  const panel = page.getByRole("region", { name: "Word 产物与 DOCX 往返" });
  const legacyCard = panel.getByTestId(`word-job-${legacy.item.publicId}`);
  await expect(legacyCard).toContainText("导出功能已更新，请重新导出此文稿版本。");
  await expect(legacyCard.getByRole("button", { name: "重试作业", exact: true })).toHaveCount(0);
  await legacyCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidenceRoot, "legacy-regeneration-required.png"), fullPage: false });
  evidence.legacyV1 = { controlledFailure: true, messageVisible: true, retryHidden: true };
  await expect(panel.getByLabel("Word 精确版本")).toContainText(`v3 · revision #${current.revisionId}`);
  await panel.getByRole("button", { name: "导出 v3 为 DOCX" }).click();
  await expect(panel.getByRole("status")).toContainText(`revision #${current.revisionId}`);
  assert.equal(await runOne(), expectMissingFont ? "failed" : "completed");
  const downloadVersion = async (revisionId: number, filename: string) => {
    const card = panel.locator("article").filter({ hasText: new RegExp(`Word v\\d+ · revision #${revisionId}(?:\\D|$)`) });
    await expect(card).toHaveCount(1, { timeout: 20_000 });
    await expect(card).toContainText("ooxml-academic-v2");
    const download = page.waitForEvent("download");
    await card.getByRole("button", { name: "下载 DOCX", exact: true }).click();
    const result = await download;
    assert.equal(await result.failure(), null);
    const bytes = await readFile((await result.path())!);
    await writeFile(join(evidenceRoot, filename), bytes);
    return documentXml(bytes);
  };
  if (expectMissingFont) {
    await expect(panel.getByTestId(`word-job-${exported.item.publicId}`)).toContainText("word_render_cjk_font_missing");
    await expect(panel.getByRole("button", { name: "下载 DOCX", exact: true })).toHaveCount(0);
    await panel.getByTestId(`word-job-${exported.item.publicId}`).scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(evidenceRoot, "render-dependency-rejection.png"), fullPage: false });
  } else {
    const oldXml = await downloadVersion(previous.revisionId, "revision-2.docx");
    for (const marker of [...paragraphs, ...Array.from({ length: 201 }, (_, index) => `ITEM_${index}_END`), "RESTART_A", "RESTART_B"]) {
      assert.equal(oldXml.split(`>${marker}<`).length - 1, 1, `body marker ${marker} must occur exactly once`);
    }
    assert.ok(!oldXml.includes("CURRENT_REVISION_ONLY"));
    const currentXml = await downloadVersion(current.revisionId, "revision-3.docx");
    assert.ok(currentXml.includes("CURRENT_REVISION_ONLY"));
    assert.ok(!currentXml.includes("BODY_0_END"));
    await page.screenshot({ path: join(evidenceRoot, "exact-version-downloads.png"), fullPage: false });
  }

  const excessiveBody = Array.from({ length: 5_001 }, (_, index) => `p${index}`).join("\n\n");
  const excess = await caller.researchManuscripts.commitRevision({ projectId, manuscriptId, manuscriptVersion: current.version,
    baseRevisionId: current.revisionId, idempotencyKey: randomUUID(), sections: [{ sectionKey: "section_excess", heading: "Structure budget", level: 1, content: excessiveBody }] });
  const excessRead = await caller.researchManuscripts.revisionById({ projectId, manuscriptId, revisionId: excess.revisionId });
  assert.equal(excessRead.sections[0]!.content, excessiveBody);
  const rejected = await caller.researchWordArtifacts.createExport({ projectId, manuscriptId, revisionId: excess.revisionId, requestKey: randomUUID() });
  assert.equal(await runOne(), "failed");
  const rejectedJob = (await caller.researchWordArtifacts.byJobId({ projectId, jobPublicId: rejected.item.publicId })).item;
  assert.equal(rejectedJob.failure?.code, "word_block_limit_exceeded");
  assert.equal((await caller.researchWordArtifacts.listVersions({ projectId, manuscriptId })).items.length, expectMissingFont ? 0 : 2);
  evidence.versions = await db.select({ revisionId: schema.researchWordArtifactVersions.revisionId,
    generator: schema.researchWordArtifactVersions.generatorVersion, package: schema.researchWordArtifactVersions.packageGateStatus,
    packageHash: schema.researchWordArtifactVersions.packageGateResultHash, reopen: schema.researchWordArtifactVersions.reopenGateStatus,
    reopenHash: schema.researchWordArtifactVersions.reopenGateResultHash, render: schema.researchWordArtifactVersions.renderGateStatus,
    renderHash: schema.researchWordArtifactVersions.renderGateResultHash, pageCount: schema.researchWordArtifactVersions.pageCount,
    objectSha256: schema.researchWordArtifactVersions.objectSha256 }).from(schema.researchWordArtifactVersions)
    .where(eq(schema.researchWordArtifactVersions.manuscriptId, manuscriptId));
  evidence.structure = { rejectedBlocks: 5_001, rejection: rejectedJob.failure?.code, fullBodyReadable: true,
    oldRevisionExactMarkers: expectMissingFont ? null : 704, currentRevisionIsolated: !expectMissingFont };
  await page.reload();
  await expect(panel.getByTestId(`word-job-${rejected.item.publicId}`)).toContainText("word_block_limit_exceeded");
  await panel.getByTestId(`word-job-${rejected.item.publicId}`).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidenceRoot, "structure-budget-rejection.png"), fullPage: false });
  assert.deepEqual(externalResponses, []);
  evidence.externalResponses = externalResponses.length;
  evidence.blockedExternalRequests = blockedUrls.length;
  t.diagnostic(`Word acceptance evidence: ${evidenceRoot}; ${expectMissingFont ? "render unavailable: no published artifacts" : "two exact revisions; 704 body markers"}; 5001-block rejection; ${blockedUrls.length} external requests blocked; fixture cleanup enabled`);
});
