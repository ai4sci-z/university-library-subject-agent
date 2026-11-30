import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import {
  cleanupResearchRevisionFixtures,
  createResearchRevisionFixture
} from "./fixtures/research-revision-test-fixture.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Revision HTTP access requires the fixed isolated 127.0.0.1:3307 DATABASE_URL");
}

function collectKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => {
    output.add(key);
    collectKeys(item, output);
  });
  return output;
}

async function responseData<T>(response: Response): Promise<{ payload: unknown; data: T }> {
  const payload: unknown = JSON.parse(await response.text());
  const result = payload && typeof payload === "object" ? (payload as { result?: { data?: T } }).result : undefined;
  assert.ok(result && "data" in result);
  return { payload, data: result.data as T };
}

test("真实 tRPC 传输严格隔离研究修订 ID、外发确认、补丁正文和 proposal finalize", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "研究修订 HTTP 测试只能运行在隔离库");
  const environment: Record<string, string> = {
    NODE_ENV: "production", REDIS_URL: "",
    LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "",
    SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "", OPENAI_API_KEY: "", OPENAI_BASE_URL: "",
    CLAUDE_API_KEY: "", CLAUDE_BASE_URL: "",
    DEEPSEEK_BASE_URL: "", WEB_SEARCH_ENDPOINT: "", WEB_SEARCH_API_KEY: "",
    RESEARCH_REVISION_GENERATOR_MODEL_ID: "deepseek-v4-flash",
    RESEARCH_REVISION_REVIEWER_MODEL_ID: "deepseek-v4-flash-thinking"
  };
  environment["JWT_SECRET"] = randomUUID();
  environment["DEEPSEEK_API_KEY"] = `synthetic-${randomUUID()}`;
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  // Hono requests stay in-process. Any fetch, including a model request, is a test failure.
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("Revision HTTP test forbids external fetch"); });
  const [{ appRouter }, trpcModule, auth, store, contract, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/trpc.ts"), import("../src/api/auth.ts"),
    import("../src/lib/research-revision-store.ts"), import("../src/lib/research-revision-contract.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  for (const procedure of ["researchRevisions.processing", "researchRevisions.create", "researchRevisions.list",
    "researchRevisions.byId", "researchRevisions.cancel", "researchRevisions.retry",
    "researchRevisions.decidePatch", "researchRevisions.finalize"]) {
    assert.ok(appRouter._def.procedures[procedure], `${procedure} 尚未挂载`);
  }
  const marker = randomUUID();
  const identities = {
    owner: { id: 988_711, name: "修订 HTTP 所有者", role: "user" as const },
    editor: { id: 988_712, name: "修订 HTTP 编辑", role: "user" as const },
    reviewer: { id: 988_713, name: "修订 HTTP 评审", role: "user" as const },
    viewer: { id: 988_714, name: "修订 HTTP 查看", role: "user" as const },
    outsider: { id: 988_715, name: "修订 HTTP 外部", role: "user" as const },
    adminOutside: { id: 988_716, name: "修订 HTTP 管理员", role: "admin" as const },
    ownerB: { id: 988_717, name: "修订 HTTP 乙所有者", role: "user" as const },
    expertOutside: { id: 988_718, name: "修订 HTTP 外部专家", role: "expert" as const },
    sharedEditor: { id: 988_719, name: "修订 HTTP 双项目编辑", role: "user" as const }
  };
  const userIds = Object.values(identities).map((identity) => identity.id);
  const ownedUserIds: number[] = [];
  const projectIds: number[] = [];
  const app = new Hono();
  app.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc", req: context.req.raw, router: appRouter, createContext: trpcModule.createContext
  }));
  app.onError((_error, context) => context.json({ message: "服务器处理请求失败" }, 500));

  t.after(async () => {
    try {
      if (ownedUserIds.length) {
        // Also collect a project if fixture creation failed before returning its ID.
        const ownedProjects = await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
          .where(drizzle.inArray(schema.researchProjects.ownerId, ownedUserIds));
        const cleanupProjects = [...new Set([...projectIds, ...ownedProjects.map(row => row.id)])];
        await cleanupResearchRevisionFixtures({ appRouter, db, schema, drizzle, projectIds: cleanupProjects, userIds: ownedUserIds });
        assert.deepEqual(await db.select({ id: schema.users.id }).from(schema.users)
          .where(drizzle.inArray(schema.users.id, ownedUserIds)), []);
      }
    } finally {
      await pool.end();
    }
    assert.equal(fetchMock.mock.callCount(), 0, "No provider or network calls are permitted");
    t.diagnostic("CLEANUP disposable fixture accounts absent; external fetch attempts 0");
  });
  for (const [table, column] of [[schema.users, schema.users.id], [schema.localUsers, schema.localUsers.userId],
    [schema.auditLogs, schema.auditLogs.actorId], [schema.researchProjects, schema.researchProjects.ownerId]] as const) {
    assert.equal((await db.select().from(table).where(drizzle.inArray(column, userIds)).limit(1)).length, 0,
      "Disposable revision HTTP identities already exist; refuse to overwrite or clean another run");
  }
  await db.insert(schema.users).values(Object.values(identities).map((identity) => ({
    id: identity.id, name: identity.name, email: `revision-http-${identity.id}@example.invalid`, role: identity.role
  })));
  ownedUserIds.push(...userIds);
  await db.insert(schema.localUsers).values(Object.values(identities).map((identity) => ({
    userId: identity.id, username: `revision-http-${identity.id}-${marker}`, displayName: identity.name,
    email: `revision-http-${identity.id}@example.invalid`, role: identity.role,
    passwordHash: "integration-test-not-a-login-secret", status: "active" as const,
    sessionVersion: 1, emailVerifiedAt: new Date()
  })));
  const tokens = Object.fromEntries(await Promise.all(Object.entries(identities).map(async ([name, identity]) => [
    name, await auth.signToken(identity.id, identity.role, identity.name, 1)
  ]))) as Record<keyof typeof identities, string>;
  const direct = (identity: (typeof identities)[keyof typeof identities]) => appRouter.createCaller({
    user: identity, authMethod: "local" as const, requestId: `revision-http-${marker}-${identity.id}`,
    clientAddressHash: "revision-http"
  });
  const owner = direct(identities.owner);
  const ownerB = direct(identities.ownerB);
  const a = await createResearchRevisionFixture({ appRouter, db, schema, drizzle,
    ownerId: identities.owner.id, label: "HTTP甲", marker });
  const b = await createResearchRevisionFixture({ appRouter, db, schema, drizzle,
    ownerId: identities.ownerB.id, label: "HTTP乙", marker });
  projectIds.push(a.project.id, b.project.id);
  await db.insert(schema.projectMembers).values([
    { projectId: a.project.id, userId: identities.editor.id, role: "editor" },
    { projectId: a.project.id, userId: identities.reviewer.id, role: "reviewer" },
    { projectId: a.project.id, userId: identities.viewer.id, role: "viewer" },
    { projectId: a.project.id, userId: identities.sharedEditor.id, role: "editor" },
    { projectId: b.project.id, userId: identities.sharedEditor.id, role: "editor" }
  ]);

  const post = (procedure: string, input: unknown, token?: string) => app.request(`http://localhost/trpc/${procedure}`, {
    method: "POST", headers: {
      ...(token ? { "x-local-auth-token": token } : {}), "content-type": "application/json",
      "x-request-id": `revision-http-${randomUUID()}`
    }, body: JSON.stringify(input)
  });
  const get = (procedure: string, input: unknown, token?: string) => app.request(
    `http://localhost/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: token ? { "x-local-auth-token": token } : {} }
  );
  const processingResponse = await get("researchRevisions.processing", { projectId: a.project.id }, tokens.owner);
  assert.equal(processingResponse.status, 200);
  const processing = (await responseData<{ enabled: boolean; generatorModelAlias: string; reviewerModelAlias: string }>(processingResponse)).data;
  assert.equal(processing.enabled, true);
  const input = (requestKey: string, overrides: Record<string, unknown> = {}) => ({
    projectId: a.project.id, manuscriptId: a.manuscriptId, baseRevisionId: a.revisionId,
    targetSectionId: a.sectionId, evidenceIds: [a.evidenceId], objective: "通过真实传输生成候选修订",
    requestKey, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias,
    confirmedReviewerModelAlias: processing.reviewerModelAlias, ...overrides
  });
  const footprint = async () => ({
    jobs: Number((await db.select({ count: drizzle.count() }).from(schema.researchRevisionJobs)
      .where(drizzle.eq(schema.researchRevisionJobs.projectId, a.project.id)))[0]!.count),
    proposals: Number((await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
      .where(drizzle.eq(schema.manuscriptProposals.projectId, a.project.id)))[0]!.count),
    revisions: Number((await db.select({ count: drizzle.count() }).from(schema.manuscriptRevisions)
      .where(drizzle.eq(schema.manuscriptRevisions.projectId, a.project.id)))[0]!.count),
    currentRevisionId: (await db.select({ id: schema.researchManuscripts.currentRevisionId }).from(schema.researchManuscripts)
      .where(drizzle.eq(schema.researchManuscripts.id, a.manuscriptId)))[0]?.id,
    audits: Number((await db.select({ count: drizzle.count() }).from(schema.auditLogs)
      .where(drizzle.inArray(schema.auditLogs.actorId, userIds)))[0]!.count)
  });
  const projectTables = {
    members: schema.projectMembers, manuscripts: schema.researchManuscripts,
    revisions: schema.manuscriptRevisions, sections: schema.manuscriptSections,
    proposals: schema.manuscriptProposals, proposalSections: schema.manuscriptProposalSections,
    jobs: schema.researchRevisionJobs, patchSets: schema.researchRevisionPatchSets,
    patches: schema.researchRevisionPatchItems, decisions: schema.researchRevisionPatchDecisions,
    findings: schema.researchRevisionFindings, patchEvidence: schema.researchRevisionPatchEvidence,
    claims: schema.researchClaims, evidence: schema.claimEvidence, regions: schema.evidenceRegions,
    sources: schema.researchSources, snapshots: schema.sourceSnapshots,
    corpusSources: schema.researchCorpusSources, chunks: schema.researchSourceChunks
  };
  async function fullState() {
    const rows: Record<string, unknown> = {};
    for (const [name, table] of Object.entries(projectTables)) {
      rows[name] = await db.select().from(table).where(drizzle.inArray(table.projectId, projectIds)).orderBy(table.id);
    }
    rows.projects = await db.select().from(schema.researchProjects)
      .where(drizzle.inArray(schema.researchProjects.id, projectIds)).orderBy(schema.researchProjects.id);
    rows.audits = await db.select().from(schema.auditLogs)
      .where(drizzle.inArray(schema.auditLogs.actorId, userIds)).orderBy(schema.auditLogs.id);
    return rows;
  }
  async function unchanged(request: () => Promise<Response>, status: number, label: string) {
    const before = await fullState();
    const response = await request();
    assert.equal(response.status, status, label);
    assert.deepEqual(await fullState(), before, `${label}: no row, version, decision, proposal or audit changes`);
    assert.equal(fetchMock.mock.callCount(), 0, `${label}: no outbound request`);
    return response;
  }

  const beforeDenials = await footprint();
  for (const [field, value] of Object.entries({
    status: "completed", createdBy: identities.owner.id, provider: "forged", model: "forged",
    baseUrl: "https://attacker.invalid", apiKey: "forged", outputProposalId: 7,
    generatorOutput: { replacement: "forged" }, reviewerOutput: { decision: "approve" },
    requestHash: "a".repeat(64), leaseOwner: "attacker", checkpoint: { raw: true }
  })) {
    assert.equal((await post("researchRevisions.create", input(`ma-${field.slice(0, 4)}-${marker}`,
      { [field]: value }), tokens.owner)).status, 400, `严格输入必须拒绝 ${field}`);
  }
  assert.equal((await post("researchRevisions.create", input(`idor-m-${marker}`, { manuscriptId: b.manuscriptId }), tokens.owner)).status, 404);
  assert.equal((await post("researchRevisions.create", input(`idor-r-${marker}`, { baseRevisionId: b.revisionId }), tokens.owner)).status, 409);
  assert.equal((await post("researchRevisions.create", input(`idor-s-${marker}`, { targetSectionId: b.sectionId }), tokens.owner)).status, 404);
  assert.equal((await post("researchRevisions.create", input(`idor-e-${marker}`, { evidenceIds: [b.evidenceId] }), tokens.owner)).status, 409);
  assert.deepEqual(await footprint(), beforeDenials, "匿名/角色/BOLA/mass assignment 拒绝必须零业务与审计副作用");

  const createKey = `httpc-${marker}`;
  const createdResponse = await post("researchRevisions.create", input(createKey), tokens.editor);
  assert.equal(createdResponse.status, 200);
  const created = (await responseData<{ job: { id: string; version: number } }>(createdResponse)).data;
  const replayResponse = await post("researchRevisions.create", input(createKey), tokens.editor);
  assert.equal(replayResponse.status, 200);
  assert.equal((await responseData<{ job: { id: string } }>(replayResponse)).data.job.id, created.job.id);
  assert.equal((await post("researchRevisions.create", input(createKey, { objective: "同 key 异 payload" }), tokens.editor)).status, 409);

  async function materializeWaiting(publicId: string, label: string, projectId = a.project.id) {
    const leaseOwner = `http-worker-${label}`;
    const queued = await store.findResearchRevisionJob(projectId, publicId);
    assert.ok(queued);
    await store.loadResearchRevisionJobInput(queued);
    await db.update(schema.researchRevisionJobs).set({
      status: "running", phase: "generate", attempt: 1, leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 60_000), heartbeatAt: new Date(), startedAt: new Date(),
      nextAttemptAt: null, version: queued.version + 1
    })
      .where(drizzle.eq(schema.researchRevisionJobs.id, queued.id));
    const claimed = await store.findResearchRevisionJob(projectId, publicId);
    assert.ok(claimed && claimed.publicId === publicId);
    const loaded = await store.loadResearchRevisionJobInput(claimed);
    const start = loaded.baseSection.content.indexOf("十个");
    const patchSet = contract.materializeResearchRevisionPatchSet({
      baseSection: loaded.baseSection, allowedEvidenceKeys: loaded.evidence.map((item) => item.evidenceKey),
      output: { summary: `HTTP_GENERATOR_${label}`, patches: [{ sectionKey: loaded.baseSection.sectionKey,
        start, end: start + 2, before: "十个", replacement: "十二个", intent: "factual",
        rationale: `HTTP_RATIONALE_${label}`, evidenceKeys: [loaded.evidence[0]!.evidenceKey] }] }
    });
    const review = contract.materializeResearchRevisionReview({
      patchSet, allowedEvidenceKeys: loaded.evidence.map((item) => item.evidenceKey),
      output: { overall: "approve", summary: `HTTP_REVIEW_${label}`,
        findings: [{ patchKey: patchSet.patches[0]!.patchKey, severity: "info", category: "evidence",
          message: `HTTP_FINDING_${label}`, evidenceKeys: [loaded.evidence[0]!.evidenceKey] }],
        patchReviews: [{ patchKey: patchSet.patches[0]!.patchKey, recommendation: "accept",
          reason: `HTTP_REASON_${label}`, evidenceKeys: [loaded.evidence[0]!.evidenceKey] }] }
    });
    assert.equal(await store.beginResearchRevisionReview({ jobId: claimed.id, owner: leaseOwner }), true);
    assert.equal(await store.completeResearchRevisionReview({ jobId: claimed.id, owner: leaseOwner, patchSet, review,
      generatorUsage: { inputTokens: 10, outputTokens: 10, costMicros: 20 },
      reviewerUsage: { inputTokens: 10, outputTokens: 10, costMicros: 20 } }), true);
  }
  await materializeWaiting(created.job.id, "FINALIZE");
  const viewResponse = await get("researchRevisions.byId", { projectId: a.project.id, jobId: created.job.id }, tokens.viewer);
  assert.equal(viewResponse.status, 200);
  const view = await responseData<{ job: { id: string; version: number }; patchSet: {
    version: number; items: Array<{ id: string; version: number; before: string; replacement: string }>
  } }>(viewResponse);
  assert.equal(view.data.patchSet.items[0]?.before, "十个");
  const item = view.data.patchSet.items[0]!;
  const decisionKey = `httpd-${marker}`;
  const decideInput = { projectId: a.project.id, jobId: created.job.id, patchItemId: item.id,
    expectedJobVersion: view.data.job.version, expectedPatchSetVersion: view.data.patchSet.version,
    expectedPatchItemVersion: item.version, decision: "accept", requestKey: decisionKey };

  const cancelledCreateResponse = await post("researchRevisions.create", input(`ac-${marker}`), tokens.owner);
  assert.equal(cancelledCreateResponse.status, 200);
  const cancelledCreate = (await responseData<{ job: { id: string; version: number } }>(cancelledCreateResponse)).data;
  const cancelledResponse = await post("researchRevisions.cancel", {
    projectId: a.project.id, jobId: cancelledCreate.job.id, expectedVersion: cancelledCreate.job.version
  }, tokens.owner);
  assert.equal(cancelledResponse.status, 200);
  const cancelledA = (await responseData<{ job: { id: string; version: number; status: string } }>(cancelledResponse)).data;
  assert.equal(cancelledA.job.status, "cancelled");
  const retryAInput = { projectId: a.project.id, jobId: cancelledA.job.id, expectedVersion: cancelledA.job.version,
    requestKey: `ar-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias,
    confirmedReviewerModelAlias: processing.reviewerModelAlias };
  const bInput = input(`bc-${marker}`, { projectId: b.project.id, manuscriptId: b.manuscriptId,
    baseRevisionId: b.revisionId, targetSectionId: b.sectionId, evidenceIds: [b.evidenceId] });
  const createdBResponse = await post("researchRevisions.create", bInput, tokens.ownerB);
  assert.equal(createdBResponse.status, 200);
  const createdB = (await responseData<{ job: { id: string } }>(createdBResponse)).data;
  await materializeWaiting(createdB.job.id, "PROJECT_B", b.project.id);
  const bViewResponse = await get("researchRevisions.byId", { projectId: b.project.id, jobId: createdB.job.id }, tokens.ownerB);
  assert.equal(bViewResponse.status, 200);
  const bView = (await responseData<typeof view.data>(bViewResponse)).data;
  const archivedManuscript = await owner.researchManuscripts.create({ projectId: a.project.id, title: "Archived HTTP fixture" });
  await db.update(schema.researchManuscripts).set({ archivedAt: new Date() })
    .where(drizzle.eq(schema.researchManuscripts.id, archivedManuscript.id));

  const readers = ["owner", "editor", "reviewer", "viewer"] as const;
  const outsiders = ["outsider", "expertOutside", "adminOutside"] as const;
  const readCases = [
    { path: "researchManuscripts.list", run: (token?: string) => get("researchManuscripts.list", { projectId: a.project.id }, token),
      check: (data: any) => assert.deepEqual(data.items.map((entry: { id: number }) => entry.id), [a.manuscriptId]) },
    { path: "researchRevisions.processing", run: (token?: string) => get("researchRevisions.processing", { projectId: a.project.id }, token),
      check: (data: any) => assert.deepEqual(data, processing) },
    { path: "researchRevisions.list", run: (token?: string) => get("researchRevisions.list", { projectId: a.project.id, manuscriptId: a.manuscriptId }, token),
      check: (data: any) => {
        assert.deepEqual(data.items.map((entry: { id: string }) => entry.id).sort(), [created.job.id, cancelledA.job.id].sort());
        assert.ok(data.items.every((entry: { projectId: number; manuscriptId: number }) => entry.projectId === a.project.id && entry.manuscriptId === a.manuscriptId));
      } },
    { path: "researchRevisions.byId", run: (token?: string) => get("researchRevisions.byId", { projectId: a.project.id, jobId: created.job.id }, token),
      check: (data: any) => { assert.equal(data.job.id, created.job.id); assert.equal(data.patchSet.items[0].id, item.id); } }
  ];
  for (const route of readCases) await t.test(`${route.path}: authenticated roles, anonymous and outsiders`, async () => {
    await unchanged(() => route.run(), 401, `${route.path}: anonymous`);
    for (const name of outsiders) await unchanged(() => route.run(tokens[name]), 404, `${route.path}: ${name}`);
    for (const name of readers) {
      const result = await unchanged(() => route.run(tokens[name]), 200, `${route.path}: ${name}`);
      route.check((await responseData(result)).data);
    }
  });
  const writeCases = [
    { path: "researchRevisions.create", body: input(`den-${marker}`) },
    { path: "researchRevisions.cancel", body: { projectId: a.project.id, jobId: created.job.id, expectedVersion: view.data.job.version } },
    { path: "researchRevisions.retry", body: retryAInput },
    { path: "researchRevisions.decidePatch", body: decideInput },
    { path: "researchRevisions.finalize", body: { projectId: a.project.id, jobId: created.job.id,
      expectedJobVersion: view.data.job.version, expectedPatchSetVersion: view.data.patchSet.version,
      requestKey: `denf-${marker}`, title: "Denied HTTP finalize" } }
  ];
  for (const route of writeCases) await t.test(`${route.path}: denied roles leave complete A/B state unchanged`, async () => {
    await unchanged(() => post(route.path, route.body), 401, `${route.path}: anonymous`);
    for (const name of outsiders) await unchanged(() => post(route.path, route.body, tokens[name]), 404, `${route.path}: ${name}`);
    for (const name of ["reviewer", "viewer"] as const) {
      await unchanged(() => post(route.path, route.body, tokens[name]), 403, `${route.path}: ${name}`);
    }
  });
  await t.test("Project membership does not authorize a different project's job, manuscript or patch", async () => {
    for (const name of ["owner", "sharedEditor"] as const) {
      const token = tokens[name];
      const listResponse = await unchanged(() => get("researchRevisions.list", {
        projectId: a.project.id, manuscriptId: b.manuscriptId
      }, token), 200, `${name}: B manuscript filter under A`);
      assert.deepEqual((await responseData<{ items: unknown[] }>(listResponse)).data.items, []);
      await unchanged(() => get("researchRevisions.byId", { projectId: a.project.id, jobId: createdB.job.id }, token), 404, `${name}: B job under A`);
      for (const route of writeCases.filter(route => route.path !== "researchRevisions.create")) {
        await unchanged(() => post(route.path, { ...route.body, jobId: createdB.job.id }, token), 404, `${name}: ${route.path} B job under A`);
      }
      await unchanged(() => post("researchRevisions.decidePatch", { ...decideInput, patchItemId: bView.patchSet.items[0]!.id }, token),
        404, `${name}: B patch under A job`);
    }
    await unchanged(() => get("researchManuscripts.list", { projectId: b.project.id }, tokens.owner), 404, "A owner replacing projectId");
    await unchanged(() => get("researchRevisions.processing", { projectId: b.project.id }, tokens.owner), 404, "A owner replacing projectId processing");
    await unchanged(() => get("researchRevisions.list", { projectId: b.project.id }, tokens.owner), 404, "A owner replacing projectId list");
    await unchanged(() => get("researchRevisions.byId", { projectId: b.project.id, jobId: createdB.job.id }, tokens.owner), 404, "A owner replacing full B locator");
    for (const route of writeCases) {
      await unchanged(() => post(route.path, { ...route.body, projectId: b.project.id }, tokens.owner), 404, `A owner replacing projectId: ${route.path}`);
    }
    const sharedList = await unchanged(() => get("researchManuscripts.list", { projectId: b.project.id }, tokens.sharedEditor), 200, "Shared member B manuscript list");
    assert.deepEqual((await responseData<{ items: Array<{ id: number }> }>(sharedList)).data.items.map(row => row.id), [b.manuscriptId]);
    await unchanged(() => get("researchRevisions.byId", { projectId: b.project.id, jobId: created.job.id }, tokens.sharedEditor), 404, "Shared member A job under B");
    await unchanged(() => post("researchRevisions.decidePatch", {
      ...decideInput, projectId: b.project.id, jobId: createdB.job.id,
      expectedJobVersion: bView.job.version, expectedPatchSetVersion: bView.patchSet.version
    }, tokens.sharedEditor), 404, "Shared member A patch under B job");
    for (const [field, value, status] of [
      ["manuscriptId", b.manuscriptId, 404], ["baseRevisionId", b.revisionId, 409],
      ["targetSectionId", b.sectionId, 404], ["evidenceIds", [b.evidenceId], 409]
    ] as const) {
      await unchanged(() => post("researchRevisions.create", input(`shared-${marker}`, { [field]: value }), tokens.sharedEditor),
        status, `Shared member B ${field} under A`);
    }
  });
  await t.test("Owner and editor can cancel and retry with their own confirmation and persisted audit", async () => {
    const ownerRetry = await post("researchRevisions.retry", retryAInput, tokens.owner);
    assert.equal(ownerRetry.status, 200);
    const ownerRetried = (await responseData<{ job: { id: string; version: number; status: string } }>(ownerRetry)).data;
    assert.equal(ownerRetried.job.status, "queued");
    const editorCancel = await post("researchRevisions.cancel", {
      projectId: a.project.id, jobId: cancelledA.job.id, expectedVersion: ownerRetried.job.version
    }, tokens.editor);
    assert.equal(editorCancel.status, 200);
    const editorCancelled = (await responseData<{ job: { version: number; status: string } }>(editorCancel)).data;
    assert.equal(editorCancelled.job.status, "cancelled");
    const editorRetry = await post("researchRevisions.retry", {
      ...retryAInput, expectedVersion: editorCancelled.job.version, requestKey: `er-${marker}`
    }, tokens.editor);
    assert.equal(editorRetry.status, 200);
    const retried = await store.findResearchRevisionJob(a.project.id, cancelledA.job.id);
    assert.equal(retried?.status, "queued");
    assert.equal(retried?.confirmedBy, identities.editor.id);
    const audits = await db.select().from(schema.auditLogs).where(drizzle.and(
      drizzle.eq(schema.auditLogs.targetId, cancelledA.job.id), drizzle.inArray(schema.auditLogs.actorId, userIds)
    ));
    for (const actor of [identities.owner, identities.editor]) for (const action of ["research_revision.cancel", "research_revision.disclose_retry"]) {
      assert.equal(audits.filter(row => row.actorId === actor.id && row.action === action).length, 1, `${actor.name}: ${action}`);
    }
  });
  for (const [field, value] of Object.entries({ actorId: identities.owner.id, requestHash: "x", decidedBy: identities.owner.id,
    provider: "forged", output: "forged", safeResult: "forged" })) {
    assert.equal((await post("researchRevisions.decidePatch", { ...decideInput, [field]: value }, tokens.editor)).status, 400);
  }
  const decidedResponse = await post("researchRevisions.decidePatch", decideInput, tokens.editor);
  assert.equal(decidedResponse.status, 200);
  const decided = (await responseData<{ job: { version: number }; patchSet: { version: number } }>(decidedResponse)).data;
  const finalInput = { projectId: a.project.id, jobId: created.job.id, expectedJobVersion: decided.job.version,
    expectedPatchSetVersion: decided.patchSet.version, requestKey: `httpf-${marker}`, title: "HTTP 候选修订" };
  const finalizeResponse = await post("researchRevisions.finalize", finalInput, tokens.owner);
  assert.equal(finalizeResponse.status, 200);
  const finalized = await responseData<{ outputProposalId: number; proposalOnly: boolean; idempotent: boolean }>(finalizeResponse);
  assert.equal(finalized.data.proposalOnly, true);
  assert.equal(finalized.data.idempotent, false);
  const exactReplay = await post("researchRevisions.finalize", finalInput, tokens.owner);
  assert.equal(exactReplay.status, 200);
  assert.equal((await responseData<{ idempotent: boolean }>(exactReplay)).data.idempotent, true);
  assert.equal((await post("researchRevisions.finalize", { ...finalInput, title: "不同标题" }, tokens.owner)).status, 409);
  assert.equal((await post("researchRevisions.finalize", { ...finalInput, requestKey: `other-${marker}` }, tokens.owner)).status, 409);
  assert.equal((await footprint()).currentRevisionId, beforeDenials.currentRevisionId);

  await t.test("Owner can decide and project editor can finalize only that project's proposal", async () => {
    const bDecisionResponse = await post("researchRevisions.decidePatch", {
      ...decideInput, projectId: b.project.id, jobId: createdB.job.id, patchItemId: bView.patchSet.items[0]!.id,
      expectedJobVersion: bView.job.version, expectedPatchSetVersion: bView.patchSet.version,
      expectedPatchItemVersion: bView.patchSet.items[0]!.version, requestKey: `bd-${marker}`
    }, tokens.ownerB);
    assert.equal(bDecisionResponse.status, 200);
    const bDecided = (await responseData<typeof view.data>(bDecisionResponse)).data;
    const bFinalizeResponse = await post("researchRevisions.finalize", {
      projectId: b.project.id, jobId: createdB.job.id, expectedJobVersion: bDecided.job.version,
      expectedPatchSetVersion: bDecided.patchSet.version, requestKey: `bf-${marker}`, title: "B editor proposal"
    }, tokens.sharedEditor);
    assert.equal(bFinalizeResponse.status, 200);
    const bFinal = (await responseData<{ outputProposalId: number; proposalOnly: boolean }>(bFinalizeResponse)).data;
    assert.equal(bFinal.proposalOnly, true);
    const [proposal] = await db.select().from(schema.manuscriptProposals).where(drizzle.eq(schema.manuscriptProposals.id, bFinal.outputProposalId));
    assert.equal(proposal?.projectId, b.project.id);
    assert.equal(proposal?.manuscriptId, b.manuscriptId);
    const [manuscript] = await db.select().from(schema.researchManuscripts).where(drizzle.eq(schema.researchManuscripts.id, b.manuscriptId));
    assert.equal(manuscript?.currentRevisionId, b.revisionId);
  });

  const revokedResponse = await post("researchRevisions.create", input(`httprv-${marker}`), tokens.owner);
  assert.equal(revokedResponse.status, 200);
  const revoked = (await responseData<{ job: { id: string; version: number } }>(revokedResponse)).data;
  await materializeWaiting(revoked.job.id, "REVOKED");
  const visibleBeforeRevoke = await get("researchRevisions.byId", { projectId: a.project.id, jobId: revoked.job.id }, tokens.viewer);
  assert.equal(visibleBeforeRevoke.status, 200);
  assert.match(await visibleBeforeRevoke.clone().text(), /HTTP_FINDING_REVOKED/);
  await owner.researchCorpora.sources.revoke({ projectId: a.project.id, corpusSourceId: a.corpusSourceId,
    expectedVersion: 1, scope: "corpus", reason: "HTTP 修订撤权" });
  const hidden = await get("researchRevisions.byId", { projectId: a.project.id, jobId: revoked.job.id }, tokens.viewer);
  assert.equal(hidden.status, 200);
  const hiddenResult = await responseData<{ job: { status: string }; patchSet: unknown }>(hidden);
  assert.equal(hiddenResult.data.job.status, "stale");
  assert.equal(hiddenResult.data.patchSet, null);
  assert.doesNotMatch(JSON.stringify(hiddenResult.payload), /HTTP_(FINDING|RATIONALE|REASON)_REVOKED/);

  const dtoKeys = collectKeys({ view: view.payload, finalized: finalized.payload, hidden: hiddenResult.payload });
  for (const forbidden of ["leaseOwner", "leaseExpiresAt", "checkpoint", "requestKey", "requestHash", "confirmedBy",
    "createdBy", "errorCategory", "apiKey", "baseUrl", "providerResponse", "rawResponse"]) {
    assert.equal(dtoKeys.has(forbidden), false, `真实传输 DTO 不得暴露 ${forbidden}`);
  }

  // Retry is a distinct external disclosure and must require literal true each time.
  const retryCreate = await ownerB.researchRevisions.create({
    projectId: b.project.id, manuscriptId: b.manuscriptId, baseRevisionId: b.revisionId,
    targetSectionId: b.sectionId, evidenceIds: [b.evidenceId], objective: "HTTP retry",
    requestKey: `rhc-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias,
    confirmedReviewerModelAlias: processing.reviewerModelAlias
  });
  assert.equal((await post("researchRevisions.cancel", {
    projectId: b.project.id, jobId: retryCreate.job.id, expectedVersion: retryCreate.job.version
  }, tokens.ownerB)).status, 200);
  const cancelled = await ownerB.researchRevisions.byId({ projectId: b.project.id, jobId: retryCreate.job.id });
  const retryInput = { projectId: b.project.id, jobId: retryCreate.job.id, expectedVersion: cancelled.job.version,
    requestKey: `rhr-${marker}`, confirmExternalProcessing: true,
    confirmedGeneratorModelAlias: processing.generatorModelAlias,
    confirmedReviewerModelAlias: processing.reviewerModelAlias };
  assert.equal((await post("researchRevisions.retry", { ...retryInput, confirmExternalProcessing: false }, tokens.ownerB)).status, 400);
  assert.equal((await post("researchRevisions.retry", retryInput, tokens.ownerB)).status, 200);
  assert.equal((await post("researchRevisions.retry", retryInput, tokens.ownerB)).status, 200);

  await t.test("Archived project retains member read access and hides finalized patch text without allowing writes", async () => {
    await db.update(schema.researchProjects).set({ status: "archived", archivedAt: new Date() })
      .where(drizzle.eq(schema.researchProjects.id, a.project.id));
    try {
      for (const name of readers) {
        const manuscripts = await unchanged(() => get("researchManuscripts.list", { projectId: a.project.id }, tokens[name]), 200, `${name}: archived manuscript list`);
        assert.deepEqual((await responseData<{ items: Array<{ id: number }> }>(manuscripts)).data.items.map(row => row.id), [a.manuscriptId]);
        const jobs = await unchanged(() => get("researchRevisions.list", { projectId: a.project.id }, tokens[name]), 200, `${name}: archived revision list`);
        assert.deepEqual((await responseData<{ items: Array<{ id: string }> }>(jobs)).data.items.map(row => row.id).sort(),
          [created.job.id, cancelledA.job.id, revoked.job.id].sort());
        await unchanged(() => get("researchRevisions.processing", { projectId: a.project.id }, tokens[name]), 200, `${name}: archived processing`);
        const response = await unchanged(() => get("researchRevisions.byId", { projectId: a.project.id, jobId: created.job.id }, tokens[name]), 200, `${name}: archived finalized job`);
        const data = (await responseData<{ job: { status: string }; patchSet: unknown }>(response)).data;
        assert.equal(data.job.status, "completed");
        assert.equal(data.patchSet, null);
      }
      for (const route of writeCases) {
        for (const name of ["owner", "editor"] as const) {
          await unchanged(() => post(route.path, route.body, tokens[name]), 409, `${name}: archived ${route.path}`);
        }
        for (const name of ["reviewer", "viewer"] as const) {
          await unchanged(() => post(route.path, route.body, tokens[name]), 403, `${name}: archived read-only ${route.path}`);
        }
      }
    } finally {
      await db.update(schema.researchProjects).set({ status: "active", archivedAt: null })
        .where(drizzle.eq(schema.researchProjects.id, a.project.id));
    }
  });

  const auditRows = await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
  const auditJson = JSON.stringify(auditRows);
  assert.equal(auditJson.includes(a.sourceContent), false);
  assert.equal(auditJson.includes("HTTP_FINDING"), false);
  assert.equal(auditRows.filter((row: { action: string; targetId: unknown }) =>
    row.action === "research_revision.disclose_create" && String(row.targetId) === created.job.id).length, 1,
  "create disclosure replay must not duplicate audit");
  assert.equal(auditRows.filter((row: { action: string; targetId: unknown }) =>
    row.action === "research_revision.disclose_retry" && String(row.targetId) === retryCreate.job.id).length, 1,
  "retry disclosure replay must not duplicate audit");
});
