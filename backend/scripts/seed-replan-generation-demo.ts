/**
 * Incremental local fixture only. Run explicitly from backend after the 0059 handoff:
 * node --import tsx scripts/seed-replan-generation-demo.ts --confirm-local-synthetic-demo
 * The operator supplies the private environment wrapper; this script never changes service configuration.
 * No queue worker is started. Each new project commits only with a terminal generation job.
 * Initial manuscript/node history is synthetic; only proposal generation uses a real loopback HTTP call.
 * Previews remain paused/ready for viewing and approval. Start a NEW run for real research:
 * the temporary fixture model is intentionally absent from the daily model registry.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as s from "../src/db/schema.js";
import { manuscriptContentHash, normalizeManuscriptSections } from "../src/lib/manuscript-sections.js";
import { applyResearchPlanNodeConstraint, researchPlanExecutionBasisHashes, researchPlanNodeSpecHash,
  validateResearchPlan } from "../src/lib/research-plan-contract.js";
import { bindResearchNodeExecutorConfig, type ResearchNodeModelDependencies } from "../src/lib/research-node-model.js";
import { compileReworkProposal, freezeReplanInput, hashReplanInput, type FrozenReplanInput,
  type ReworkProposal } from "../src/lib/research-replan-generation-contract.js";
import { prepareReplanGenerationCall } from "../src/lib/research-replan-generation-model.js";
import type { ModelOption } from "../src/lib/model-registry.js";
import type { AgentRunTransaction } from "../src/lib/agent-run-store.js";

export const DEMO_MARKER = "local-replan-generation-demo-v1";
export const DEMO_ROLES = ["user", "expert", "admin"] as const;
type DemoRole = typeof DEMO_ROLES[number];
export const DEMO_DESCRIPTION = "[本地合成演示] 原文、草稿与既有节点均为合成数据；重做方案由本机固定响应夹具生成。仅供查看预览和审批，不代表真实模型或科研质量；用量为夹具字节计数，费用为零。继续真实研究请新建运行。";
const MODEL_ID = "local-replan-demo-v1";
const FIXTURE_TIMEOUT_MS = 5_000;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]));
  return value;
}
const digest = (value: unknown) => sha(JSON.stringify(ordered(value)));
const outputHash = (value: string) => digest(value.normalize("NFC").replace(/\s+/g, " ").trim());

export function demoIdentity(userId: number, role: DemoRole) {
  assert.ok(Number.isSafeInteger(userId) && userId > 0 && userId <= 2_147_483_647 && DEMO_ROLES.includes(role));
  const id = (kind: string) => {
    const hex = sha(`${DEMO_MARKER}:${userId}:${role}:${kind}`);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  return { id, title: `[本地合成演示] ${role} 草稿重做方案` };
}

export function assertReplanDemoTarget(databaseUrl: string, nodeEnv?: string, executorMode?: string) {
  let url: URL;
  try { url = new URL(databaseUrl); } catch { throw new Error("DEMO_LOCAL_DATABASE_REQUIRED"); }
  const daily = url.port === "3306" && url.pathname === "/subject_agent";
  const isolated = nodeEnv === "test" && url.port === "3307" && url.pathname === "/subject_agent_test";
  if (![undefined, "development", "test"].includes(nodeEnv) || url.protocol !== "mysql:"
    || url.hostname !== "127.0.0.1" || (!daily && !isolated)
    || url.search || url.hash || ![undefined, "", "deterministic"].includes(executorMode)) {
    throw new Error("DEMO_REQUIRES_EXACT_LOCAL_DATABASE_AND_DETERMINISTIC_CONFIG");
  }
  return { isolated };
}

export function demoModelDependencies(baseUrl: string, token: string, fetch: typeof globalThis.fetch): ResearchNodeModelDependencies {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password
    || url.search || url.hash || url.href !== baseUrl
    || !/^\/replan-demo-[a-f0-9-]{36}\/v1$/.test(url.pathname)) throw new Error("DEMO_LOOPBACK_ONLY");
  const model: ModelOption = { id: MODEL_ID, label: "本地合成演示", family: "fixture", provider: "local-fixture",
    hint: "固定响应，无质量含义", baseUrl, model: MODEL_ID, apiKeyEnv: "UNUSED_LOCAL_REPLAN_DEMO",
    transport: "openai_chat_completions", reasoning: false, priority: 0 };
  return {
    findModel: (id) => id === MODEL_ID ? { ...model } : undefined,
    assertModelAllowed: (value) => { assert.deepEqual(value, model); },
    resolveApiKey: (value) => { assert.deepEqual(value, model); return token; },
    providerUserId: (userId) => `local_replan_demo_${userId}`,
    fetch: async (target, init) => {
      if (String(target) !== `${baseUrl}/chat/completions` || init?.method !== "POST"
        || typeof init.body !== "string" || new Headers(init.headers).get("authorization") !== `Bearer ${token}`) {
        throw new Error("DEMO_REQUEST_OUT_OF_SCOPE");
      }
      return fetch(target, { ...init, redirect: "error" });
    }
  };
}

const proposal: ReworkProposal = { schemaVersion: 1,
  actions: ["将示例观察与真实结论明确分开", "保留本地合成演示标记"],
  checkpoints: ["不声称真实模型质量或调查结果", "说明资料限制"], evidenceKeys: [] };

export function demoFixtureResponse(body: string) {
  if (Buffer.byteLength(body) > 128_000) throw new Error("DEMO_REQUEST_TOO_LARGE");
  const value = JSON.parse(body);
  if (value.model !== MODEL_ID || value.stream !== false || !Array.isArray(value.messages) || value.messages.length !== 2
    || value.messages[0]?.role !== "system" || value.messages[1]?.role !== "user"
    || !value.messages.every((message: { content?: unknown }) => typeof message.content === "string")
    || !value.messages[1].content.includes("[本地合成演示]")) throw new Error("DEMO_REQUEST_INVALID");
  const content = JSON.stringify(proposal);
  const usage = { prompt_tokens: Buffer.byteLength(JSON.stringify(value.messages)), completion_tokens: Buffer.byteLength(content) };
  if (!Number.isInteger(value.max_tokens) || value.max_tokens < usage.completion_tokens) throw new Error("DEMO_OUTPUT_BUDGET");
  return { choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } };
}

async function startLoopbackFixture() {
  const path = `/replan-demo-${randomUUID()}/v1`;
  const token = randomUUID();
  const receipts: Array<{ requestHash: string; inputTokens: number; outputTokens: number }> = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== `${path}/chat/completions`
        || req.socket.remoteAddress !== "127.0.0.1" || req.headers.authorization !== `Bearer ${token}`) throw new Error();
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 128_000) throw new Error(); chunks.push(Buffer.from(chunk)); }
      const body = Buffer.concat(chunks).toString("utf8"), requestHash = sha(body);
      if (receipts.length >= 3 || receipts.some((entry) => entry.requestHash === requestHash)) throw new Error();
      const result = demoFixtureResponse(body);
      receipts.push({ requestHash, inputTokens: result.usage.prompt_tokens, outputTokens: result.usage.completion_tokens });
      res.writeHead(200, { "content-type": "application/json", "connection": "close" }); res.end(JSON.stringify(result));
    } catch { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":"local_fixture_rejected"}'); }
  });
  server.requestTimeout = FIXTURE_TIMEOUT_MS;
  server.headersTimeout = FIXTURE_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("DEMO_FIXTURE_ADDRESS");
  const baseUrl = `http://127.0.0.1:${address.port}${path}`;
  // Native HTTP with a fixed host/port bypasses environment proxies and global fetch dispatchers.
  const fetch: typeof globalThis.fetch = async (target, init) => new Promise<Response>((resolve, reject) => {
    if (String(target) !== `${baseUrl}/chat/completions` || typeof init?.body !== "string") return reject(new Error("DEMO_LOOPBACK_ONLY"));
    const req = httpRequest({ hostname: "127.0.0.1", port: address.port, path: `${path}/chat/completions`, method: "POST",
      agent: false, headers: Object.fromEntries(new Headers(init.headers).entries()), signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = []; let bytes = 0;
      res.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 128_000) res.destroy(new Error("DEMO_RESPONSE_TOO_LARGE")); else chunks.push(chunk); });
      res.on("error", reject);
      res.on("end", () => resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500,
        headers: { "content-type": "application/json" } })));
    });
    req.on("error", reject); req.setTimeout(FIXTURE_TIMEOUT_MS, () => req.destroy(new Error("DEMO_TIMEOUT"))); req.end(init.body);
  });
  return { dependencies: demoModelDependencies(baseUrl, token, fetch), receipts,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

export function demoPlan() {
  return validateResearchPlan({ schemaVersion: 1, objective: "[本地合成演示] 改善图书馆资源发现笔记的表达与边界说明",
    constraints: ["所有内容均为本地合成演示，不得解释为真实科研结论"],
    deliverables: [{ key: "demo", kind: "chat_text", title: "合成笔记", description: DEMO_DESCRIPTION }],
    sourceRequirements: [], successCriteria: ["明确示例与真实证据的区别"],
    budget: { maxTokens: 180_000, maxCostMicros: 0, maxWallTimeMs: 90_000, maxToolCalls: 3, maxConcurrency: 1 },
    nodes: (["analyze", "draft", "review"] as const).map((key, ordinal, keys) => ({ key, kind: key,
      title: ["整理合成笔记", "编写合成草稿", "人工审阅"][ordinal],
      instructions: "仅整理本地合成笔记，不扩展为真实研究结论", dependsOn: ordinal ? [keys[ordinal - 1]] : [],
      requiresUserApproval: key === "review", sourceRequirements: [], budget: { maxTokens: 60_000, maxWallTimeMs: 30_000, maxToolCalls: 1 } })) });
}
export function demoSections() {
  return normalizeManuscriptSections([{ sectionKey: "demo_intro", heading: "本地合成演示说明", level: 1,
    content: `${DEMO_DESCRIPTION}\n\n校园图书馆可以按学科整理资源目录。本例没有调查数据，只用于展示草稿、反馈和重做要求的界面。` }]);
}
export const demoNodeOutput = (key: string) => key === "analyze"
  ? "[本地合成演示] 材料仅包含操作示例，没有可推导真实效果的调查数据。"
  : "[本地合成演示] 图书馆按学科整理资源可能帮助读者查找资料。本草稿仅为虚构说明，待进一步补充资料限制。";

export interface DemoReferences {
  userId: number; role: DemoRole; projectId: number; manuscriptId: number; revisionId: number;
  planId: number; planVersionId: number; runId: number; analyzeId: number; draftId: number;
}
export function demoFrozenInput(ref: DemoReferences, dependencies: ResearchNodeModelDependencies, confirmedAt: string) {
  const ids = demoIdentity(ref.userId, ref.role), built = demoPlan(), sections = demoSections();
  const draft = built.plan.nodes.find((node) => node.key === "draft")!;
  const config = bindResearchNodeExecutorConfig({ mode: "model", modelId: MODEL_ID, maxOutputTokens: 1_024,
    timeoutMs: FIXTURE_TIMEOUT_MS, inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 }, dependencies);
  const feedback = "保留本地合成演示标记，明确现有材料不能支持真实效果结论。";
  return freezeReplanInput({ contractVersion: "research-replan-generation.v1",
    run: { id: ref.runId, publicId: ids.id("run"), userId: ref.userId, version: 1 },
    binding: { projectId: ref.projectId, manuscriptId: ref.manuscriptId, inputRevisionId: ref.revisionId, version: 1,
      planId: ref.planId, planVersionId: ref.planVersionId, planContentHash: built.contentHash, contextPacketId: null, contextPacketHash: null },
    planVersionPublicId: ids.id("plan-version"), plan: built.plan,
    manuscriptHead: { currentRevisionId: ref.revisionId, version: 1 }, inputRevisionHash: manuscriptContentHash(sections),
    draft: { id: ref.draftId, publicId: ids.id("draft"), nodeKey: "draft", version: 1,
      nodeSpecHash: researchPlanNodeSpecHash(draft), executionBasisHash: researchPlanExecutionBasisHashes(built.plan).draft,
      executionInputHash: digest({ syntheticSeed: DEMO_MARKER, node: "draft", sections }),
      outputHash: outputHash(demoNodeOutput("draft")), outputContent: demoNodeOutput("draft") },
    dependencyOutputs: [{ id: ref.analyzeId, nodeKey: "analyze", version: 1,
      outputHash: outputHash(demoNodeOutput("analyze")), outputContent: demoNodeOutput("analyze") }],
    sections: sections.map(({ heading, content, sortOrder }) => ({ heading, content, sortOrder })), sources: [], contextEvidence: [],
    execution: { mode: "model", config, limits: { maxTokens: 180_000, maxCostMicros: 0, maxWallTimeMs: 90_000 },
      confirmation: { configHash: sha(JSON.stringify({ version: "research-execution-confirmation-v1", config: ordered(config) })),
        confirmedBy: ref.userId, confirmedAt } },
    feedback: { original: feedback, normalized: feedback.normalize("NFKC").trim().replace(/\s+/gu, " ") } });
}

async function insertPreview(tx: AgentRunTransaction, frozen: Readonly<FrozenReplanInput>, generationPublicId: string,
  inputHash: string, compiled: ReturnType<typeof compileReworkProposal> & { ok: true }) {
  const { projectId, planId, planVersionId } = frozen.binding, runId = frozen.run.id;
  const applied = applyResearchPlanNodeConstraint({ plan: frozen.plan, targetNodeKey: "draft", constraint: compiled.value.constraint });
  const requestHash = digest({ contract: "research-replan-generation-preview.v1", generationId: generationPublicId,
    inputHash, constraintHash: compiled.value.constraintHash });
  const [candidate] = await tx.insert(s.researchPlanVersions).values({ publicId: randomUUID(), projectId, planId,
    versionNo: 2, parentVersionId: planVersionId, status: "draft", contentHash: applied.preview.candidatePlanHash,
    planJson: applied.candidatePlan, topologicalOrder: validateResearchPlan(applied.candidatePlan).topologicalOrder,
    modelAlias: MODEL_ID, modelMode: "json", promptVersion: "research-replan-generation-json.v1", schemaContractVersion: "research-plan-v1",
    requestKey: generationPublicId, requestHash, createdBy: frozen.run.userId, changeSummary: "[本地合成演示] 固定夹具生成的重做预览" });
  const [replan] = await tx.insert(s.agentRunReplans).values({ publicId: randomUUID(), projectId, runId, planId,
    basePlanVersionId: planVersionId, basePlanContentHash: frozen.binding.planContentHash,
    candidatePlanVersionId: Number(candidate.insertId), candidatePlanContentHash: compiled.value.candidatePlanContentHash,
    scope: "node", operation: "append", targetNodeKey: "draft", constraintText: compiled.value.constraint,
    constraintHash: compiled.value.constraintHash, constraintBytes: Buffer.byteLength(compiled.value.constraint),
    impactHash: compiled.value.impactHash, baseRunVersion: 1, baseBindingVersion: 1,
    requestKey: generationPublicId, requestHash, createdBy: frozen.run.userId });
  const replanId = Number(replan.insertId);
  const nodes = await tx.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, runId));
  await tx.insert(s.agentRunReplanNodes).values(applied.preview.nodes.map((impact) => {
    const node = nodes.find((row) => row.nodeKey === impact.key)!;
    return { projectId, runId, replanId, nodeKey: node.nodeKey, ordinal: node.ordinal, baseNodeRunId: node.id,
      directChanged: impact.directChanged, affected: impact.affected, reusable: !impact.affected && node.status === "succeeded",
      baseNodeSpecHash: node.nodeSpecHash, candidateNodeSpecHash: impact.candidateNodeSpecHash,
      baseExecutionBasisHash: node.executionBasisHash, candidateExecutionBasisHash: impact.candidateExecutionBasisHash };
  }));
  return replanId;
}

export async function seedReplanGenerationDemo() {
  // Importing this file for pure tests neither loads .env nor constructs a database pool/server.
  const { env } = await import("../src/env.js");
  assertReplanDemoTarget(env.DATABASE_URL, env.NODE_ENV, process.env.RESEARCH_EXECUTOR_MODE);
  const { db, pool } = await import("../src/db/client.js");
  let fixture: Awaited<ReturnType<typeof startLoopbackFixture>> | undefined;
  try {
    const migrationHash = sha(await readFile(new URL("../drizzle/0059_research_replan_generation_jobs.sql", import.meta.url)));
    const [ledger] = await db.execute(sql`select hash from __drizzle_migrations where hash=${migrationHash}`);
    assert.ok(Array.isArray(ledger) && ledger.length === 1, "DEMO_REQUIRES_APPLIED_0059");
    const accounts = await db.select({ local: s.localUsers, user: s.users }).from(s.localUsers)
      .innerJoin(s.users, eq(s.users.id, s.localUsers.userId)).where(inArray(s.localUsers.username, [...DEMO_ROLES]));
    for (const role of DEMO_ROLES) assert.equal(accounts.filter(({ local, user }) => local.username === role
      && local.status === "active" && local.role === role && user.role === role).length, 1, "DEMO_REQUIRES_EXISTING_ACTIVE_ROLE_ACCOUNTS");
    const { initialAgentState } = await import("../src/lib/agent-run-store.js");
    const { lockGenerationForPreview, markGenerationReady } = await import("../src/lib/research-replan-generation-store.js");
    const { replanBudgetArgsSchema, settleResearchModelCallInTransaction, readResearchNodeBudgetLedger,
      assertResearchGenerationBudgetLinks } = await import("../src/lib/research-node-budget-store.js");
    fixture = await startLoopbackFixture();
    const results = [];
    for (const role of DEMO_ROLES) {
      const userId = accounts.find(({ local }) => local.username === role)!.user.id;
      const ids = demoIdentity(userId, role);
      results.push(await db.transaction(async (tx) => {
        await tx.select().from(s.users).where(eq(s.users.id, userId)).for("update");
        const [account] = await tx.select({ local: s.localUsers, user: s.users }).from(s.localUsers)
          .innerJoin(s.users, eq(s.users.id, s.localUsers.userId)).where(eq(s.localUsers.username, role)).for("update");
        if (account?.user.id !== userId || account.local.status !== "active" || account.local.role !== role || account.user.role !== role) {
          return { account: role, status: "account_changed_preserved" as const };
        }
        const [prior] = await tx.select({ id: s.agentRuns.id }).from(s.agentRuns).where(eq(s.agentRuns.publicId, ids.id("run"))).for("update");
        const [sameProject] = await tx.select({ id: s.researchProjects.id }).from(s.researchProjects)
          .where(and(eq(s.researchProjects.ownerId, userId), eq(s.researchProjects.title, ids.title))).for("update");
        if (prior || sameProject) return { account: role, status: "existing_records_preserved" as const };
        const now = new Date();
        const projectId = Number((await tx.insert(s.researchProjects).values({ ownerId: userId, title: ids.title,
          description: `${DEMO_MARKER}\n${DEMO_DESCRIPTION}` }))[0].insertId);
        await tx.insert(s.projectMembers).values({ projectId, userId, role: "owner" });
        const manuscriptId = Number((await tx.insert(s.researchManuscripts).values({ projectId, title: "[本地合成演示] 资源发现笔记", createdBy: userId }))[0].insertId);
        const sections = demoSections(), built = demoPlan();
        const revisionId = Number((await tx.insert(s.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
          contentHash: manuscriptContentHash(sections), idempotencyKey: ids.id("revision"), changeSummary: DEMO_DESCRIPTION, createdBy: userId }))[0].insertId);
        await tx.insert(s.manuscriptSections).values(sections.map((section) => ({ ...section, projectId, manuscriptId, revisionId })));
        await tx.update(s.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(s.researchManuscripts.id, manuscriptId));
        const planId = Number((await tx.insert(s.researchPlans).values({ publicId: ids.id("plan"), projectId, manuscriptId,
          inputRevisionId: revisionId, title: "[本地合成演示] 草稿重做", objective: built.plan.objective, constraints: built.plan.constraints,
          requestedDeliverable: built.plan.deliverables[0], createdBy: userId, requestKey: ids.id("plan"), requestHash: digest(built.plan) }))[0].insertId);
        const planVersionId = Number((await tx.insert(s.researchPlanVersions).values({ publicId: ids.id("plan-version"), projectId, planId,
          versionNo: 1, status: "approved", contentHash: built.contentHash, planJson: built.plan, topologicalOrder: built.topologicalOrder,
          modelAlias: "synthetic-demo-seed", modelMode: "user", promptVersion: DEMO_MARKER, schemaContractVersion: "research-plan-v1",
          requestKey: ids.id("plan-version"), requestHash: digest(built.plan), changeSummary: DEMO_DESCRIPTION, createdBy: userId }))[0].insertId);
        await tx.update(s.researchPlans).set({ currentVersionId: planVersionId }).where(eq(s.researchPlans.id, planId));
        const runId = Number((await tx.insert(s.agentRuns).values({ publicId: ids.id("run"), userId, sessionId: ids.id("session"),
          requestKey: ids.id("run"), requestHash: digest({ marker: DEMO_MARKER, userId }), goal: built.plan.objective,
          status: "paused", phase: "replan_preview", version: 1, currentStep: 2, maxSteps: 3, maxToolCalls: 3,
          pauseReason: DEMO_DESCRIPTION, state: initialAgentState([]), startedAt: now }))[0].insertId);
        await tx.insert(s.agentRunResearchBindings).values({ runId, projectId, manuscriptId, inputRevisionId: revisionId,
          planId, planVersionId, planContentHash: built.contentHash });
        const basis = researchPlanExecutionBasisHashes(built.plan), nodeIds: Record<string, number> = {};
        for (const [ordinal, node] of built.plan.nodes.entries()) {
          const review = node.key === "review";
          nodeIds[node.key] = Number((await tx.insert(s.researchPlanNodeRuns).values({ publicId: ids.id(node.key), projectId, runId, planId, planVersionId,
            nodeKey: node.key, ordinal, kind: node.kind, status: review ? "waiting_for_user" : "succeeded", version: 1,
            dependencyKeys: node.dependsOn, nodeSpecHash: researchPlanNodeSpecHash(node), executionBasisHash: basis[node.key],
            executionInputHash: digest({ syntheticSeed: DEMO_MARKER, node: node.key, sections }), modelAlias: "synthetic-demo-seed",
            promptVersion: DEMO_MARKER, schemaContractVersion: "research-plan-v1", toolContractVersion: "frozen-research-input-v1",
            maxTokens: node.budget.maxTokens, maxWallTimeMs: node.budget.maxWallTimeMs, maxToolCalls: node.budget.maxToolCalls,
            waitingReason: review ? "node_approval" : null, outputKind: review ? null : "text",
            outputContent: review ? null : demoNodeOutput(node.key), outputHash: review ? null : outputHash(demoNodeOutput(node.key)),
            startedAt: review ? null : now, completedAt: review ? null : now }))[0].insertId);
        }
        const frozen = demoFrozenInput({ userId, role, projectId, manuscriptId, revisionId, planId, planVersionId, runId,
          analyzeId: nodeIds.analyze!, draftId: nodeIds.draft! }, fixture!.dependencies, now.toISOString());
        await tx.update(s.agentRuns).set({ state: { ...initialAgentState([]), researchExecution: frozen.execution,
          syntheticDemo: { marker: DEMO_MARKER, initialOutputs: "synthetic", usage: "fixture_byte_units", qualityEvidence: false } } }).where(eq(s.agentRuns.id, runId));
        const inputHash = hashReplanInput(frozen), owner = `demo-${randomUUID()}`;
        const generationId = Number((await tx.insert(s.researchReplanGenerationJobs).values({ publicId: ids.id("generation"), projectId, runId, planId,
          basePlanVersionId: planVersionId, basePlanContentHash: built.contentHash, targetNodeRunId: nodeIds.draft!,
          baseRunVersion: 1, baseBindingVersion: 1, frozenInput: frozen, inputHash, status: "running", dispatchState: "unarmed",
          version: 1, attempt: 1, leaseEpoch: 1, leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + 120_000), heartbeatAt: now,
          requestKey: ids.id("generation"), requestHash: digest({ marker: DEMO_MARKER, inputHash }), createdBy: userId, startedAt: now }))[0].insertId);
        const prepared = prepareReplanGenerationCall({ frozen, inputHash, remaining: {
          tokens: frozen.execution.limits.maxTokens, costMicros: 0, wallTimeMs: frozen.execution.limits.maxWallTimeMs } }, fixture!.dependencies);
        const args = replanBudgetArgsSchema.parse({ schemaVersion: 2, purpose: "replan_generation", projectId, runId, planVersionId,
          generationId, leaseEpoch: 1, inputHash, owner, modelAlias: prepared.modelAlias, promptVersion: prepared.promptVersion,
          requestHash: prepared.requestHash, reserved: prepared.reserved, reservedWallTimeMs: prepared.timeoutMs });
        const stepId = Number((await tx.insert(s.agentRunSteps).values({ runId, ordinal: 1, attempt: 1, kind: "research_model", status: "running",
          actionName: "research_model", actionHash: prepared.requestHash, args, result: { schemaVersion: 1, accounting: "unknown" }, startedAt: now }))[0].insertId);
        await tx.update(s.researchReplanGenerationJobs).set({ dispatchState: "armed", callStepId: stepId, version: 2 }).where(eq(s.researchReplanGenerationJobs.id, generationId));
        const receiptCount = fixture!.receipts.length, started = performance.now();
        const response = await prepared.execute(AbortSignal.timeout(FIXTURE_TIMEOUT_MS));
        assert.equal(fixture!.receipts.length, receiptCount + 1, "DEMO_REQUIRES_ONE_ACTUAL_LOOPBACK_RECEIPT");
        const receipt = fixture!.receipts[receiptCount]!;
        assert.deepEqual(response.usage, { inputTokens: receipt.inputTokens,
          outputTokens: receipt.outputTokens, reasoningTokens: 0, costMicros: 0 });
        await settleResearchModelCallInTransaction(tx, { runId, stepId, requestHash: prepared.requestHash,
          usage: response.usage, latencyMs: Math.ceil(performance.now() - started) });
        const compiled = compileReworkProposal(JSON.parse(response.content), frozen);
        if (!compiled.ok) throw new Error("DEMO_FIXED_PROPOSAL_INVALID");
        await tx.update(s.researchReplanGenerationJobs).set({ dispatchState: "received", compiledResult: compiled.value,
          compiledResultHash: digest(compiled.value), version: 3 }).where(eq(s.researchReplanGenerationJobs.id, generationId));
        const lease = { generationId, owner, leaseEpoch: 1 };
        const checked = await lockGenerationForPreview(tx, lease);
        assert.equal(checked.inputHash, inputHash);
        assert.deepEqual(checked.compiled, compiled.value);
        const replanId = await insertPreview(tx, frozen, ids.id("generation"), inputHash, compiled);
        await markGenerationReady(tx, { lease, replanId });
        const jobs = await tx.select().from(s.researchReplanGenerationJobs).where(eq(s.researchReplanGenerationJobs.runId, runId));
        const steps = await tx.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, runId));
        const accounting = readResearchNodeBudgetLedger(steps, runId);
        assertResearchGenerationBudgetLinks(accounting, jobs);
        assert.equal(jobs.length, 1); assert.equal(jobs[0]!.status, "ready");
        assert.equal(jobs[0]!.leaseOwner, null); assert.equal(jobs[0]!.leaseExpiresAt, null);
        assert.equal(accounting.total.unknownCalls, 0); assert.equal(accounting.entries.length, 1);
        const [pausedRun] = await tx.select().from(s.agentRuns).where(eq(s.agentRuns.id, runId));
        assert.equal(pausedRun?.status, "paused"); assert.equal(pausedRun?.leaseOwner, null);
        assert.equal(pausedRun?.leaseExpiresAt, null);
        await tx.insert(s.auditLogs).values({ actorId: userId, action: "research_agent.local_synthetic_demo",
          targetType: "agent_run", targetId: ids.id("run"), outcome: "success",
          actorRole: role, afterValue: { marker: DEMO_MARKER, localCalls: 1, externalCalls: 0, qualityEvidence: false,
            requestHash: prepared.requestHash, requestBodyHash: receipt.requestHash,
            inputTokens: receipt.inputTokens, outputTokens: receipt.outputTokens } });
        await tx.insert(s.agentRunEvents).values({ runId, eventType: "status", payload: { status: "paused", phase: "replan_preview" } });
        return { account: role, projectId, runId: ids.id("run"), status: "ready" as const, localCalls: 1,
          requestHash: prepared.requestHash, receipt: { requestBodyHash: receipt.requestHash,
            inputTokens: receipt.inputTokens, outputTokens: receipt.outputTokens } };
      }));
    }
    return { marker: DEMO_MARKER, results, localCalls: fixture.receipts.length, externalCalls: 0, qualityEvidence: false };
  } finally { try { await fixture?.close(); } finally { await pool.end(); } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.slice(2).length !== 1 || process.argv[2] !== "--confirm-local-synthetic-demo") {
    console.error("Usage: node --import tsx scripts/seed-replan-generation-demo.ts --confirm-local-synthetic-demo");
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(await seedReplanGenerationDemo())); }
    catch { console.error("Local synthetic demo did not finish; committed demo projects are preserved. Do not infer successful seeding from this run."); process.exitCode = 1; }
  }
}
