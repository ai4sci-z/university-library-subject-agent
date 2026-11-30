import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { localUsers, projectMembers, researchCorpora, researchCorpusSourceHeads, researchCorpusSources,
  researchIndexJobs, researchIngestionJobs, researchProjects, researchSourceObjects, users } from "../src/db/schema.js";
import { env } from "../src/env.js";
import { cancelResearchIndex, enqueueResearchIndexes } from "../src/lib/research-index-store.js";
import { runOneResearchIndex } from "../src/lib/research-index-worker.js";
import { checkpointResearchIngestion, completeResearchIngestion, createOrReuseResearchIngestion,
  failResearchIngestion, loadResearchIngestionInput, parseResearchIngestionCheckpoint,
  persistResearchParsedBlocks, persistResearchSourceChunks, requestResearchIngestionPause,
  type ResearchIngestionRegistrationResult } from "../src/lib/research-ingestion-store.js";
import { runOneResearchIngestionJob } from "../src/lib/research-ingestion-worker.js";
import { LocalResearchObjectStore } from "../src/lib/research-object-store.js";
import type { ResearchEmbeddingConfig } from "../src/lib/research-embedding.js";
import type { SessionUser } from "../src/trpc.js";

const ROLES = ["user", "expert", "admin"] as const;
type DemoRole = typeof ROLES[number];
const DEMO_MARKER = "local-research-index-demo-v1";
const DEMO_DESCRIPTION = "本地合成演示数据，不是真实论文或科研结论。原文件和解析片段已保存；本演示未配置向量服务，不生成向量或宣称语义检索效果。索引记录用于查看真实取消及未配置失败状态，配置服务后可手动重试。";

// Used only to register demo jobs. No provider request is ever dispatched with it.
const DEMO_INDEX_CONFIG: ResearchEmbeddingConfig = {
  provider: "openai-compatible", baseUrl: "https://local-index-demo.invalid/v1",
  apiKey: "local-demo-disabled", model: "local-demo-no-model", modelVersion: "demo-v1",
  batchSize: 2, timeoutMs: 1_000, maxAttempts: 1
};

function stableId(value: string) {
  const hex = createHash("sha256").update(`${DEMO_MARKER}:${value}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function assertResearchIndexDemoDatabase(databaseUrl: string, nodeEnv: string | undefined) {
  let url: URL;
  try { url = new URL(databaseUrl); } catch { throw new Error("索引演示仅允许本地开发库或隔离测试库"); }
  if (nodeEnv === "production" || ![undefined, "development", "test"].includes(nodeEnv)
    || url.protocol !== "mysql:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.search || url.hash
    || !((url.port === "3306" && url.pathname === "/subject_agent")
      || (url.port === "3307" && url.pathname === "/subject_agent_test"))) {
    throw new Error("索引演示仅允许非生产环境的本机3306/subject_agent或3307/subject_agent_test");
  }
  return { isolated: url.port === "3307" };
}

function demoDocuments(role: DemoRole) {
  return [
    {
      filename: "校园图书馆资源发现_合成演示.txt", mimeType: "text/plain",
      content: `本地索引演示：校园图书馆资源发现\n\n这是为 ${role} 账号编写的合成材料，不代表任何高校的真实调查或研究成果。\n\n资源发现\n图书馆将期刊目录、学位论文和开放学术资源按学科组织。学生可通过关键词查找资源，并核对题名、来源和使用许可。演示关键词：校园资源发现。\n\n使用边界\n这份文本仅用于本地文件读取、段落解析、来源定位和索引任务状态测试。当前演示没有配置向量服务，未进行真实语义检索或模型推理。\n`
    },
    {
      filename: "科研资料整理与来源核验_合成演示.md", mimeType: "text/markdown",
      content: `# 科研资料整理与来源核验\n\n本材料为 ${role} 账号的本地合成示例，不是真实论文。\n\n## 资料整理\n研究者整理阅读笔记时，应保留文献题名、文件来源和段落位置。不同章节的笔记可通过关键词查找，引用前应回到原文核对。演示关键词：来源核验。\n\n## 索引构建\n解析完成后可查看文本片段与对应文件。本地演示不调用模型，不生成向量；构建记录真实展示未配置服务的失败原因。\n\n## 结论边界\n示例内容与数据完全合成，仅用于操作测试，不可作为真实学术证据。\n`
    }
  ];
}

async function ensureDemoProject(actor: SessionUser, role: DemoRole) {
  return db.transaction(async (tx) => {
    // The user row serializes concurrent seed invocations before a project exists.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, actor.id)).for("update");
    const corpusPublicId = stableId(`${actor.id}:corpus`);
    const [existing] = await tx.select().from(researchCorpora).where(eq(researchCorpora.publicId, corpusPublicId));
    if (existing) {
      const [project] = await tx.select().from(researchProjects).where(eq(researchProjects.id, existing.projectId)).for("update");
      const [member] = await tx.select().from(projectMembers).where(and(eq(projectMembers.projectId, existing.projectId), eq(projectMembers.userId, actor.id)));
      const reason = !project || project.ownerId !== actor.id || !member || member.role !== "owner" ? "membership_changed"
        : project.status !== "active" ? "project_archived" : existing.status !== "active" ? "corpus_archived" : null;
      return { projectId: existing.projectId, corpusId: existing.id, reason };
    }
    const title = `[本地索引演示] ${role} 文献解析与索引状态`;
    const [sameTitle] = await tx.select({ id: researchProjects.id }).from(researchProjects)
      .where(and(eq(researchProjects.ownerId, actor.id), eq(researchProjects.title, title)));
    if (sameTitle) return { projectId: sameTitle.id, corpusId: null, reason: "existing_project_preserved" };
    const [project] = await tx.insert(researchProjects).values({ ownerId: actor.id, title, description: `${DEMO_MARKER}\n${DEMO_DESCRIPTION}` });
    const projectId = Number(project.insertId);
    await tx.insert(projectMembers).values({ projectId, userId: actor.id, role: "owner" });
    const [corpus] = await tx.insert(researchCorpora).values({ publicId: corpusPublicId, projectId,
      name: "本地合成语料（TXT / Markdown）", description: DEMO_DESCRIPTION, createdBy: actor.id });
    return { projectId, corpusId: Number(corpus.insertId), reason: null };
  });
}

type Scope = { projectId: number; corpusId: number };

async function parseNewDemoIngestion(scope: Scope, registration: ResearchIngestionRegistrationResult,
  requestKey: string, actor: SessionUser, objectStore: LocalResearchObjectStore) {
  const owner = `local-demo-${randomUUID()}`;
  const jobId = registration.job.id;
  try {
    return await runOneResearchIngestionJob({ owner, objectStore, dependencies: {
      claim: async (workerOwner, leaseMs) => db.transaction(async (tx) => {
        const [project] = await tx.select().from(researchProjects).where(eq(researchProjects.id, scope.projectId)).for("update");
        const [corpus] = await tx.select().from(researchCorpora).where(eq(researchCorpora.id, scope.corpusId)).for("share");
        const [member] = await tx.select().from(projectMembers).where(and(eq(projectMembers.projectId, scope.projectId), eq(projectMembers.userId, actor.id))).for("share");
        const [account] = await tx.select().from(localUsers).where(eq(localUsers.userId, actor.id)).for("share");
        if (project?.status !== "active" || corpus?.status !== "active" || member?.role !== "owner" || account?.status !== "active") return null;
        const now = new Date();
        const [written] = await tx.update(researchIngestionJobs).set({
          status: "running", leaseOwner: workerOwner, leaseExpiresAt: new Date(now.getTime() + leaseMs),
          heartbeatAt: now, startedAt: now, attempt: sql`${researchIngestionJobs.attempt} + 1`, version: sql`${researchIngestionJobs.version} + 1`
        }).where(and(eq(researchIngestionJobs.id, jobId), eq(researchIngestionJobs.projectId, scope.projectId),
          eq(researchIngestionJobs.corpusId, scope.corpusId), eq(researchIngestionJobs.createdBy, actor.id),
          eq(researchIngestionJobs.requestKey, requestKey), eq(researchIngestionJobs.version, registration.job.version),
          eq(researchIngestionJobs.status, "queued"), isNull(researchIngestionJobs.pauseRequestedAt),
          isNull(researchIngestionJobs.cancelRequestedAt), isNull(researchIngestionJobs.nextAttemptAt),
          lt(researchIngestionJobs.attempt, researchIngestionJobs.maxAttempts)));
        if (written.affectedRows !== 1) return null;
        await tx.update(researchCorpusSources).set({ status: "ingesting" }).where(and(
          eq(researchCorpusSources.id, registration.corpusSourceId), eq(researchCorpusSources.projectId, scope.projectId),
          eq(researchCorpusSources.status, "pending")
        ));
        const [job] = await tx.select().from(researchIngestionJobs).where(eq(researchIngestionJobs.id, jobId));
        return { job: job!, checkpoint: parseResearchIngestionCheckpoint(job!.checkpoint) };
      }),
      load: loadResearchIngestionInput,
      readObject: (key) => objectStore.read(key),
      checkpoint: checkpointResearchIngestion,
      persistBlocks: persistResearchParsedBlocks,
      persistChunks: persistResearchSourceChunks,
      complete: completeResearchIngestion,
      // A demo parse failure must not become a background retry consumed by the daily worker.
      fail: (input) => failResearchIngestion({ ...input, retryable: false })
      // Deliberately no embed dependency, including when the process has real model credentials.
    } });
  } finally {
    const [remaining] = await db.select().from(researchIngestionJobs).where(eq(researchIngestionJobs.id, jobId));
    if (remaining?.status === "queued") await requestResearchIngestionPause(jobId, actor.id, "演示初始化未完成，保持暂停以免后台自动处理");
    if (remaining?.status === "running" && remaining.leaseOwner === owner) await failResearchIngestion({
      jobId, owner, errorCode: "demo_seed_incomplete", errorMessage: "本地演示解析未完成，请在页面核对后重试", retryable: false
    });
  }
}

async function seedIndexRecord(scope: Scope, corpusSourceId: number, ingestionJobId: number, actor: SessionUser, ordinal: number) {
  const requestKey = stableId(`${actor.id}:index:${ordinal}`);
  const [prior] = await db.select().from(researchIndexJobs).where(and(eq(researchIndexJobs.projectId, scope.projectId),
    eq(researchIndexJobs.ingestionJobId, ingestionJobId), eq(researchIndexJobs.createdBy, actor.id), eq(researchIndexJobs.requestKey, requestKey)));
  if (prior) return { id: prior.id, status: prior.status, preserved: true };
  const result = await enqueueResearchIndexes({ ...scope, corpusSourceId, requestKey }, actor, DEMO_INDEX_CONFIG);
  const job = result.items[0];
  if (!job) throw new Error("本地演示未生成索引任务");
  const [owned] = await db.select().from(researchIndexJobs).where(eq(researchIndexJobs.id, job.id));
  if (owned?.requestKey !== requestKey || owned.createdBy !== actor.id) return { id: job.id, status: job.status, preserved: true };
  try {
    if (ordinal === 0) await cancelResearchIndex({ projectId: scope.projectId, jobId: job.id, expectedVersion: job.version }, actor);
    else await runOneResearchIndex({ runId: job.id, config: null });
  } finally {
    const [remaining] = await db.select().from(researchIndexJobs).where(eq(researchIndexJobs.id, job.id));
    if (remaining?.status === "queued") await cancelResearchIndex({ projectId: scope.projectId, jobId: job.id, expectedVersion: remaining.version }, actor);
  }
  const [done] = await db.select().from(researchIndexJobs).where(eq(researchIndexJobs.id, job.id));
  return { id: job.id, status: done!.status, preserved: false };
}

export interface ResearchIndexDemoOptions {
  /** Alternate existing accounts are permitted only on the isolated 3307 test database. */
  testAccountNames?: Record<DemoRole, string>;
  objectStore?: LocalResearchObjectStore;
}

/** Run from backend with its normal local env/object-store path. Never provisions or changes accounts. */
export async function seedResearchIndexDemo(options: ResearchIndexDemoOptions = {}) {
  const target = assertResearchIndexDemoDatabase(env.DATABASE_URL, env.NODE_ENV);
  if (options.testAccountNames && !target.isolated) throw new Error("测试账号替换仅允许隔离测试库");
  const names = options.testAccountNames ?? { user: "user", expert: "expert", admin: "admin" };
  const accounts = await db.select({ local: localUsers, user: users }).from(localUsers)
    .innerJoin(users, eq(users.id, localUsers.userId)).where(inArray(localUsers.username, ROLES.map((role) => names[role])));
  if (ROLES.some((role) => !accounts.some((entry) => entry.local.username === names[role]))) {
    throw new Error("请先创建user、expert、admin三个本地账号，再初始化索引演示");
  }
  const objectStore = options.objectStore ?? new LocalResearchObjectStore();
  const directory = await mkdtemp(join(tmpdir(), "research-index-demo-"));
  const results: Array<{ account: DemoRole; projectId?: number; corpusId?: number | null; status: string;
    sources?: Array<{ filename: string; ingestionId: number; status: string; index?: { id: number; status: string; preserved: boolean } }> }> = [];
  try {
    for (const role of ROLES) {
      const account = accounts.find((entry) => entry.local.username === names[role])!;
      if (account.local.status !== "active" || account.user.role !== role || account.local.role !== role) {
        results.push({ account: role, status: "account_state_preserved" });
        continue;
      }
      const actor: SessionUser = { id: account.user.id, name: account.user.name, role };
      const project = await ensureDemoProject(actor, role);
      if (project.reason || project.corpusId === null) {
        results.push({ account: role, projectId: project.projectId, corpusId: project.corpusId, status: project.reason ?? "preserved" });
        continue;
      }
      const scope = { projectId: project.projectId, corpusId: project.corpusId };
      const sources: NonNullable<(typeof results)[number]["sources"]> = [];
      for (const [ordinal, document] of demoDocuments(role).entries()) {
        const requestKey = stableId(`${actor.id}:ingestion:${ordinal}`);
        let [ingestion] = await db.select().from(researchIngestionJobs).where(and(eq(researchIngestionJobs.projectId, scope.projectId),
          eq(researchIngestionJobs.corpusId, scope.corpusId), eq(researchIngestionJobs.requestKey, requestKey), eq(researchIngestionJobs.createdBy, actor.id)));
        if (!ingestion) {
          const file = join(directory, `${role}-${ordinal}${ordinal === 0 ? ".txt" : ".md"}`);
          await writeFile(file, document.content, { mode: 0o600 });
          const stored = await objectStore.putFile({ sourcePath: file, originalFilename: document.filename, declaredMimeType: document.mimeType });
          const registration = await createOrReuseResearchIngestion({ ...scope, requestKey, stored, actor, license: "synthetic-local-demo-only" });
          if (!registration.reused.job) await parseNewDemoIngestion(scope, registration, requestKey, actor, objectStore);
          [ingestion] = await db.select().from(researchIngestionJobs).where(eq(researchIngestionJobs.id, registration.job.id));
        }
        if (!ingestion) throw new Error("本地演示摄取任务不存在");
        const [source] = await db.select({ source: researchCorpusSources, object: researchSourceObjects, head: researchCorpusSourceHeads })
          .from(researchCorpusSources).innerJoin(researchSourceObjects, eq(researchSourceObjects.id, researchCorpusSources.objectId))
          .leftJoin(researchCorpusSourceHeads, and(eq(researchCorpusSourceHeads.projectId, scope.projectId), eq(researchCorpusSourceHeads.corpusSourceId, researchCorpusSources.id)))
          .where(eq(researchCorpusSources.id, ingestion.corpusSourceId));
        const current = ingestion.status === "completed" && source?.source.status === "ready" && !source.object.revokedAt
          && !source.object.deletedAt && source.head?.ingestionJobId === ingestion.id && await objectStore.exists(source.object.storageKey);
        sources.push({ filename: document.filename, ingestionId: ingestion.id,
          status: current ? "ready" : `preserved_${ingestion.status}`,
          ...(current ? { index: await seedIndexRecord(scope, ingestion.corpusSourceId, ingestion.id, actor, ordinal) } : {}) });
      }
      results.push({ account: role, ...scope, status: sources.every((source) => source.status === "ready") ? "ready" : "preserved_or_incomplete", sources });
    }
    return { synthetic: true, embedding: "not_configured_for_demo", modelCalls: 0, results };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedResearchIndexDemo().then((result) => console.log(JSON.stringify(result)))
    .catch(() => { console.error("本地索引演示初始化未完成，请检查本地库、账号及对象存储；未输出凭证或上游信息"); process.exitCode = 1; })
    .finally(() => pool.end());
}
