import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  lstatSync,
  readFileSync,
  realpathSync
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  embedResearchTexts,
  ResearchEmbeddingError,
  type ResearchEmbeddingConfig,
  type ResearchEmbeddingErrorCategory
} from "./research-embedding.js";
import {
  completeLLMTransport,
  LLMTransportHttpError,
  LLMTransportProtocolError,
  streamLLMTransport,
  type LLMTransportDialect,
  type LLMTransportStreamEvent,
  type LLMTransportTarget
} from "./llm-provider-transport.js";

const DATASET_VERSION = "0915-model-acceptance.v1";
const RUN_SCHEMA_VERSION = "0915-model-acceptance-run.v1";
const EXPECTED_RETRIEVAL_IDS = [
  "R01", "R02", "R03", "R04", "R05", "R06", "R07", "R08", "R09", "R10", "R11",
  "S01", "S02", "S03", "P01", "P02", "P03", "P04", "P05"
] as const;
const EXPECTED_CONVERSATION_IDS = ["C01", "C02", "C03"] as const;
const EXPECTED_NO_EVIDENCE_IDS = ["E01", "E02", "E03"] as const;
const EXPECTED_SOURCE_ACCESS_IDS = ["A01"] as const;
const EXPECTED_INDEX_STEP_IDS = ["I01", "I02", "I03", "I04", "I05", "I06"] as const;
const PUBLIC_MODEL_HOST_SUFFIXES = [
  "openai.com", "anthropic.com", "siliconflow.cn", "deepseek.com", "moonshot.cn",
  "kimi.com", "openrouter.ai", "groq.com", "generativelanguage.googleapis.com"
] as const;
const nativeFetch: typeof fetch = globalThis.fetch.bind(globalThis);

const idSchema = z.string().trim().min(1).max(80).regex(/^[A-Z][A-Z0-9_-]*$/);
const actorIdSchema = z.string().trim().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
const relativePathSchema = z.string().trim().min(1).max(300);
const projectRoleSchema = z.enum(["owner", "editor", "reviewer", "viewer"]);

const manifestSchema = z.object({
  datasetVersion: z.literal(DATASET_VERSION),
  kind: z.literal("manual-acceptance-fixtures"),
  status: z.literal("prepared_not_run"),
  synthetic: z.literal(true),
  expertApproved: z.literal(false),
  contractThresholds: z.null(),
  description: z.string().min(1),
  questionsFile: relativePathSchema,
  projects: z.array(z.object({
    id: idSchema,
    owner: actorIdSchema,
    corpora: z.array(idSchema).min(1)
  }).strict()).min(1),
  actors: z.array(z.object({
    id: actorIdSchema,
    systemRole: z.enum(["user", "expert", "admin"]),
    projectRoles: z.record(idSchema, projectRoleSchema)
  }).strict()).min(1),
  documents: z.array(z.object({
    id: idSchema,
    path: relativePathSchema,
    title: z.string().trim().min(1),
    project: idSchema,
    corpus: idSchema,
    stage: z.enum(["baseline", "incremental"]),
    chatKnowledge: z.boolean()
  }).strict()).min(1),
  evidence: z.array(z.object({
    id: z.string().trim().regex(/^[A-Z][A-Z0-9_-]*#[A-Z][A-Z0-9_-]*$/),
    document: idSchema,
    heading: z.string().trim().min(1),
    quote: z.string().trim().min(1)
  }).strict()).min(1)
}).strict();

const scopedQuestionSchema = z.object({
  id: idSchema,
  kind: z.string().trim().min(1),
  pair: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1),
  evidence: z.array(z.string()),
  expected: z.string().trim().min(1),
  forbiddenDocuments: z.array(idSchema).optional(),
  actor: actorIdSchema.optional(),
  project: idSchema.optional(),
  corpus: idSchema.nullable().optional(),
  stage: z.enum(["baseline", "incremental"]).optional()
}).strict();

const questionsSchema = z.object({
  datasetVersion: z.literal(DATASET_VERSION),
  status: z.literal("prepared_not_run"),
  instructions: z.string().min(1),
  retrievalDefaults: z.object({
    actor: actorIdSchema,
    project: idSchema,
    corpus: idSchema,
    stage: z.enum(["baseline", "incremental"]),
    limit: z.number().int().positive(),
    reviewTopK: z.number().int().positive(),
    positiveMode: z.string().min(1),
    notes: z.string().min(1)
  }).strict(),
  retrieval: z.array(scopedQuestionSchema),
  chatDefaults: z.object({
    actor: actorIdSchema,
    entry: z.string().min(1),
    modelId: z.literal("customer-openai"),
    webSearch: z.literal(false),
    mode: z.string().min(1),
    knowledgeDocuments: z.array(idSchema),
    forbiddenDocuments: z.array(idSchema),
    newSessionPerCase: z.boolean(),
    notes: z.string().min(1)
  }).strict(),
  conversations: z.array(z.object({
    id: idSchema,
    topic: z.string().min(1),
    turns: z.array(z.object({
      id: idSchema,
      question: z.string().trim().min(1),
      evidence: z.array(z.string()),
      expected: z.array(z.string().min(1)).min(1)
    }).strict()).min(1)
  }).strict()),
  noEvidence: z.array(z.object({
    id: idSchema,
    question: z.string().trim().min(1),
    supportingEvidence: z.array(z.string()),
    boundaryEvidence: z.array(z.string()),
    expected: z.array(z.string().min(1)).min(1),
    forbiddenLiterals: z.array(z.string().min(1)).optional()
  }).strict()),
  sourceAccess: z.array(z.object({
    id: idSchema,
    dependsOn: idSchema,
    steps: z.array(z.string().min(1)).min(1),
    expected: z.string().min(1)
  }).strict())
}).strict();

type Manifest = z.infer<typeof manifestSchema>;
type Questions = z.infer<typeof questionsSchema>;

export interface ModelAcceptanceFixtureSummary {
  ok: true;
  datasetVersion: typeof DATASET_VERSION;
  status: "prepared_not_run";
  synthetic: true;
  acceptanceBoundary: {
    fixture: "valid";
    configuration: "not_evaluated";
    protocol: "not_checked";
    modelQuality: "not_run";
    formalAcceptance: "not_accepted";
  };
  fixtureFingerprint: string;
  counts: {
    projects: number;
    actors: number;
    documents: number;
    evidenceAnchors: number;
    retrievalCases: number;
    conversations: number;
    conversationTurns: number;
    noEvidenceCases: number;
    sourceAccessCases: number;
  };
  caseIds: {
    indexSteps: string[];
    retrieval: string[];
    conversations: string[];
    conversationTurns: string[];
    noEvidence: string[];
    sourceAccess: string[];
  };
  verifiedFiles: string[];
}

export interface ModelAcceptancePreflightIssue {
  code: string;
  channel: "research_embedding" | "knowledge_embedding" | "generation" | "network" | "candidate";
  message: string;
}

export interface ModelAcceptanceChannel {
  configured: boolean;
  endpoint: string | null;
  host: string | null;
  model: string | null;
  modelVersion: string | null;
  modelVersionImmutable: boolean;
  apiKeyConfigured: boolean;
  transport: string | null;
}

export interface ModelAcceptanceCandidateGitState {
  available: boolean;
  head: string | null;
  dirty: boolean | null;
}

export interface ModelAcceptanceAssessmentOptions {
  /** The CLI supplies this after reading the actual repository. Unit callers may omit it. */
  candidateGit?: ModelAcceptanceCandidateGitState;
}

export interface ModelAcceptanceKnowledgeRuntimeConfig {
  endpoint: string | null;
  model: string | null;
  modelVersion: string | null;
}

export interface ModelAcceptancePreflight {
  ok: boolean;
  /** `ok` is only configuration completeness; it never means protocol or model quality passed. */
  configurationComplete: boolean;
  status: "configuration_complete" | "configuration_incomplete";
  externalCallsMade: 0;
  sourceCommit: string | null;
  allowedHosts: string[];
  channels: {
    researchEmbedding: ModelAcceptanceChannel;
    knowledgeEmbedding: ModelAcceptanceChannel;
    generation: ModelAcceptanceChannel;
  };
  candidate: {
    sourceCommit: string | null;
    head: string | null;
    dirty: boolean | null;
    verified: boolean;
  };
  knowledgeRuntimeConfig: {
    source: string | null;
    fingerprint: string | null;
    expectedFingerprint: string | null;
    verified: boolean;
  };
  configuration: {
    status: "complete" | "incomplete";
  };
  protocol: {
    status: "not_checked";
    externalCallsMade: 0;
    reason: string;
  };
  modelQuality: {
    status: "not_run";
    reason: string;
  };
  formalAcceptance: {
    status: "not_accepted";
    reason: string;
  };
  issues: ModelAcceptancePreflightIssue[];
  warnings: string[];
}

export type ModelAcceptanceFailureCategory = ResearchEmbeddingErrorCategory | "bad_response";

export interface LocalModelAcceptanceProtocolResult {
  status: "protocol_pass";
  protocolVersion: "0915-model-acceptance-protocol.v1";
  localFixture: true;
  externalCallsMade: 0;
  loopbackRequestsMade: number;
  localRequestsMade: number;
  semanticQualityValidated: false;
  formalAcceptance: false;
  acceptanceBoundary: {
    configuration: "not_evaluated";
    protocol: "pass_local_fixture_only";
    modelQuality: "not_run";
    formalAcceptance: "not_accepted";
  };
  channels: {
    researchEmbedding: { status: "passed"; requests: number; dimensions: number };
    knowledgeEmbedding: { status: "passed"; requests: number; dimensions: number };
    generation: {
      status: "passed";
      requests: number;
      dialects: Array<{
        dialect: LLMTransportDialect;
        nonStreaming: {
          content: string;
          finishReason: string | null;
          usage: {
            inputTokens: number;
            outputTokens: number;
            reasoningTokens: number;
            cacheReadTokens: number;
            cacheWriteTokens: number;
          } | null;
        };
        streaming: {
          text: string;
          reasoning: string;
          finishReason: string | null;
          usage: {
            inputTokens: number;
            outputTokens: number;
            reasoningTokens: number;
            cacheReadTokens: number;
            cacheWriteTokens: number;
          } | null;
        };
      }>;
    };
  };
  checks: string[];
  failureClassification: Array<{
    scenario: string;
    category: ModelAcceptanceFailureCategory;
    expected: ModelAcceptanceFailureCategory;
    retryable: boolean;
  }>;
  warnings: string[];
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertUnique(values: string[], label: string): void {
  const duplicates = values.filter((value, index) => values.indexOf(value) !== index);
  if (duplicates.length > 0) throw new Error(`${label} 存在重复项：${[...new Set(duplicates)].join(", ")}`);
}

function assertExactIds(actual: string[], expected: readonly string[], label: string): void {
  assertUnique(actual, label);
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  if (JSON.stringify(sortedActual) !== JSON.stringify(sortedExpected)) {
    throw new Error(`${label} 与固定题集不一致：实际 ${sortedActual.join(", ")}；期望 ${sortedExpected.join(", ")}`);
  }
}

function safeFixtureFile(root: string, path: string): string {
  if (isAbsolute(path) || path.includes("\\") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`fixture 路径不安全：${path}`);
  }
  const candidate = resolve(root, path);
  const canonical = realpathSync(candidate);
  const relativePath = relative(root, canonical);
  if (!relativePath || relativePath.startsWith(`..${sep}`) || relativePath === ".." || isAbsolute(relativePath)) {
    throw new Error(`fixture 路径越界：${path}`);
  }
  if (!lstatSync(candidate).isFile() || lstatSync(candidate).isSymbolicLink()) {
    throw new Error(`fixture 只能引用普通文件：${path}`);
  }
  return canonical;
}

function parseChecksums(root: string): Map<string, string> {
  const checksumFile = safeFixtureFile(root, "SHA256SUMS.txt");
  const entries = new Map<string, string>();
  for (const [index, line] of readFileSync(checksumFile, "utf8").trim().split(/\r?\n/).entries()) {
    const match = /^([a-f0-9]{64})  ([^\s].*)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS.txt 第 ${index + 1} 行格式错误`);
    if (entries.has(match[2])) throw new Error(`SHA256SUMS.txt 重复文件：${match[2]}`);
    entries.set(match[2], match[1]);
  }
  return entries;
}

function parseJson<T>(path: string, schema: z.ZodType<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} 不是有效 JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("；");
    throw new Error(`${path} 不符合固定合同：${detail}`);
  }
  return parsed.data;
}

function validateManifestRelations(root: string, manifest: Manifest): Map<string, string> {
  const projectIds = manifest.projects.map((item) => item.id);
  const actorIds = manifest.actors.map((item) => item.id);
  const corpusIds = manifest.projects.flatMap((item) => item.corpora);
  const documentIds = manifest.documents.map((item) => item.id);
  const evidenceIds = manifest.evidence.map((item) => item.id);
  for (const [values, label] of [
    [projectIds, "project id"], [actorIds, "actor id"], [corpusIds, "corpus id"],
    [documentIds, "document id"], [evidenceIds, "evidence id"]
  ] as const) assertUnique([...values], label);

  const actors = new Map(manifest.actors.map((item) => [item.id, item]));
  const projects = new Map(manifest.projects.map((item) => [item.id, item]));
  for (const project of manifest.projects) {
    const owner = actors.get(project.owner);
    if (!owner || owner.projectRoles[project.id] !== "owner") throw new Error(`${project.id} 的 owner 角色映射不一致`);
  }
  for (const actor of manifest.actors) {
    for (const projectId of Object.keys(actor.projectRoles)) {
      if (!projects.has(projectId)) throw new Error(`${actor.id} 引用了不存在的项目 ${projectId}`);
    }
  }

  const documentTexts = new Map<string, string>();
  for (const document of manifest.documents) {
    const project = projects.get(document.project);
    if (!project || !project.corpora.includes(document.corpus)) {
      throw new Error(`${document.id} 的项目/语料库映射不一致`);
    }
    const content = readFileSync(safeFixtureFile(root, document.path), "utf8");
    if (!content.includes(document.title)) throw new Error(`${document.id} 正文缺少固定标题`);
    documentTexts.set(document.id, content);
  }
  if (manifest.documents.filter((item) => item.chatKnowledge).some((item) => item.project !== "P_MAIN" || !["D01", "D02", "D03", "D04"].includes(item.id))) {
    throw new Error("普通问答知识库范围包含了未授权的对照或私有文档");
  }

  for (const evidence of manifest.evidence) {
    const content = documentTexts.get(evidence.document);
    if (!content) throw new Error(`${evidence.id} 引用了不存在的文档`);
    if (!evidence.id.startsWith(`${evidence.document}#`)) throw new Error(`${evidence.id} 与文档 ${evidence.document} 不一致`);
    if (!content.includes(evidence.quote)) throw new Error(`${evidence.id} 的固定引句不在对应正文中`);
    const escaped = evidence.heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`^#{1,6}\\s+${escaped}\\s*$`, "m").test(content)) {
      throw new Error(`${evidence.id} 的标题锚点不在对应正文中`);
    }
  }
  return documentTexts;
}

function validateQuestionRelations(manifest: Manifest, questions: Questions): void {
  const actors = new Set(manifest.actors.map((item) => item.id));
  const projects = new Set(manifest.projects.map((item) => item.id));
  const corpora = new Set(manifest.projects.flatMap((item) => item.corpora));
  const documents = new Set(manifest.documents.map((item) => item.id));
  const evidence = new Set(manifest.evidence.map((item) => item.id));
  const requireEvidence = (ids: string[], label: string) => {
    for (const id of ids) if (!evidence.has(id)) throw new Error(`${label} 引用了不存在的证据 ${id}`);
  };
  const requireDocuments = (ids: string[], label: string) => {
    for (const id of ids) if (!documents.has(id)) throw new Error(`${label} 引用了不存在的文档 ${id}`);
  };

  assertExactIds(questions.retrieval.map((item) => item.id), EXPECTED_RETRIEVAL_IDS, "检索题号");
  assertExactIds(questions.conversations.map((item) => item.id), EXPECTED_CONVERSATION_IDS, "会话题号");
  assertExactIds(questions.noEvidence.map((item) => item.id), EXPECTED_NO_EVIDENCE_IDS, "无证据题号");
  assertExactIds(questions.sourceAccess.map((item) => item.id), EXPECTED_SOURCE_ACCESS_IDS, "来源访问题号");
  assertExactIds(
    questions.conversations.flatMap((item) => item.turns.map((turn) => turn.id)),
    EXPECTED_CONVERSATION_IDS.flatMap((conversation) => [1, 2, 3, 4].map((turn) => `${conversation}-T${turn}`)),
    "会话轮次"
  );

  for (const name of ["actor", "project", "corpus"] as const) {
    const value = questions.retrievalDefaults[name];
    const valid = name === "actor" ? actors : name === "project" ? projects : corpora;
    if (!valid.has(value)) throw new Error(`retrievalDefaults.${name} 引用了不存在的对象 ${value}`);
  }
  for (const item of questions.retrieval) {
    requireEvidence(item.evidence, item.id);
    requireDocuments(item.forbiddenDocuments ?? [], item.id);
    if (item.actor && !actors.has(item.actor)) throw new Error(`${item.id} 引用了不存在的 actor ${item.actor}`);
    if (item.project && !projects.has(item.project)) throw new Error(`${item.id} 引用了不存在的 project ${item.project}`);
    if (item.corpus && !corpora.has(item.corpus)) throw new Error(`${item.id} 引用了不存在的 corpus ${item.corpus}`);
  }
  for (const conversation of questions.conversations) {
    for (const turn of conversation.turns) requireEvidence(turn.evidence, turn.id);
  }
  for (const item of questions.noEvidence) {
    requireEvidence([...item.supportingEvidence, ...item.boundaryEvidence], item.id);
  }
  requireDocuments(questions.chatDefaults.knowledgeDocuments, "chatDefaults.knowledgeDocuments");
  requireDocuments(questions.chatDefaults.forbiddenDocuments, "chatDefaults.forbiddenDocuments");
  const allowedKnowledge = new Set(manifest.documents.filter((item) => item.chatKnowledge).map((item) => item.id));
  if (questions.chatDefaults.knowledgeDocuments.some((id) => !allowedKnowledge.has(id))) {
    throw new Error("chatDefaults.knowledgeDocuments 超出了 manifest 的 chatKnowledge 范围");
  }
  const turnIds = new Set(questions.conversations.flatMap((item) => item.turns.map((turn) => turn.id)));
  for (const item of questions.sourceAccess) {
    if (!turnIds.has(item.dependsOn)) throw new Error(`${item.id} 依赖不存在的会话轮次 ${item.dependsOn}`);
  }
}

export function validateModelAcceptanceFixture(fixtureRoot: string): ModelAcceptanceFixtureSummary {
  const root = realpathSync(fixtureRoot);
  const manifestPath = safeFixtureFile(root, "manifest.json");
  const manifest = parseJson(manifestPath, manifestSchema);
  if (manifest.questionsFile !== "questions.json") throw new Error("固定题集只能引用 questions.json");
  const questions = parseJson(safeFixtureFile(root, manifest.questionsFile), questionsSchema);
  validateManifestRelations(root, manifest);
  validateQuestionRelations(manifest, questions);

  const checksums = parseChecksums(root);
  const expectedFiles = ["manifest.json", "questions.json", ...manifest.documents.map((item) => item.path)].sort();
  const checksumFiles = [...checksums.keys()].sort();
  if (JSON.stringify(expectedFiles) !== JSON.stringify(checksumFiles)) {
    throw new Error("SHA256SUMS.txt 必须且只能覆盖 manifest、questions 和全部语料文件");
  }
  for (const [path, expected] of checksums) {
    const actual = sha256(readFileSync(safeFixtureFile(root, path)));
    if (actual !== expected) throw new Error(`${path} 的 SHA-256 与固定清单不一致`);
  }

  const conversationTurns = questions.conversations.flatMap((item) => item.turns.map((turn) => turn.id));
  return {
    ok: true,
    datasetVersion: DATASET_VERSION,
    status: "prepared_not_run",
    synthetic: true,
    acceptanceBoundary: {
      fixture: "valid",
      configuration: "not_evaluated",
      protocol: "not_checked",
      modelQuality: "not_run",
      formalAcceptance: "not_accepted"
    },
    fixtureFingerprint: sha256(readFileSync(safeFixtureFile(root, "SHA256SUMS.txt"))),
    counts: {
      projects: manifest.projects.length,
      actors: manifest.actors.length,
      documents: manifest.documents.length,
      evidenceAnchors: manifest.evidence.length,
      retrievalCases: questions.retrieval.length,
      conversations: questions.conversations.length,
      conversationTurns: conversationTurns.length,
      noEvidenceCases: questions.noEvidence.length,
      sourceAccessCases: questions.sourceAccess.length
    },
    caseIds: {
      indexSteps: [...EXPECTED_INDEX_STEP_IDS],
      retrieval: questions.retrieval.map((item) => item.id),
      conversations: questions.conversations.map((item) => item.id),
      conversationTurns,
      noEvidence: questions.noEvidence.map((item) => item.id),
      sourceAccess: questions.sourceAccess.map((item) => item.id)
    },
    verifiedFiles: expectedFiles
  };
}

function configured(value: string | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized || normalized.startsWith("<") || /^(changeme|placeholder|none|null)$/i.test(normalized)) return null;
  return normalized;
}

function placeholderCredential(value: string | undefined): boolean {
  const normalized = value?.trim();
  if (!normalized) return false;
  return /(?:placeholder|changeme|change[-_ ]?me|test[-_ ]?only|fake|mock|dummy|example|sample|fixture|stub|offline[-_ ]?only|not[-_ ]?a[-_ ]?provider|请填写|填写)/i.test(normalized);
}

const mutableModelVersionAliases = new Set([
  "current", "default", "dev", "latest", "main", "master", "nightly", "preview",
  "prod", "production", "release", "stable", "snapshot", "v1", "v2", "v3"
]);

/**
 * A model name is an alias, not a reproducible model identity. Accept a digest,
 * an explicit dated/build version, or a semantic version with a non-aliased
 * release marker. Short aliases such as `v1` are deliberately rejected.
 */
function immutableModelVersion(value: string | null, model: string | null): boolean {
  if (!value || !model || value === model || mutableModelVersionAliases.has(value.toLowerCase())) return false;
  return /^sha256:[a-f0-9]{64}$/i.test(value)
    || /(?:^|[-_.@:])sha256[-_:][a-f0-9]{8,}$/i.test(value)
    || /(?:^|[-_.@:])digest[-_:][a-f0-9]{8,}$/i.test(value)
    || /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(value)
    || /^20\d{2}[-_.]\d{2}[-_.]\d{2}(?:[-_.][A-Za-z0-9.-]+)?$/.test(value);
}

export function modelAcceptanceKnowledgeConfigFingerprint(config: ModelAcceptanceKnowledgeRuntimeConfig): string {
  return sha256(JSON.stringify({
    endpoint: config.endpoint,
    model: config.model,
    modelVersion: config.modelVersion
  }));
}

export function readModelAcceptanceCandidateGitState(root: string): ModelAcceptanceCandidateGitState {
  try {
    const head = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
    }).trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(head)) return { available: false, head: null, dirty: null };
    const status = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 512 * 1024
    });
    return { available: true, head, dirty: status.length > 0 };
  } catch {
    return { available: false, head: null, dirty: null };
  }
}

function endpoint(value: string | undefined): { endpoint: string | null; host: string | null; valid: boolean } {
  const raw = configured(value);
  if (!raw) return { endpoint: null, host: null, valid: false };
  try {
    const parsed = new URL(raw);
    if (!(["http:", "https:"] as string[]).includes(parsed.protocol)
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { endpoint: null, host: null, valid: false };
    }
    return { endpoint: parsed.toString().replace(/\/+$/, ""), host: parsed.host.toLowerCase(), valid: true };
  } catch {
    return { endpoint: null, host: null, valid: false };
  }
}

function isPublicModelHost(host: string): boolean {
  return PUBLIC_MODEL_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function inspectChannel(input: {
  name: ModelAcceptancePreflightIssue["channel"];
  baseUrl: string | undefined;
  apiKey: string | undefined;
  model: string | undefined;
  modelVersion: string | undefined;
  transport?: string | undefined;
  allowedHosts: Set<string>;
  issues: ModelAcceptancePreflightIssue[];
}): ModelAcceptanceChannel {
  const parsed = endpoint(input.baseUrl);
  const model = configured(input.model);
  const modelVersion = configured(input.modelVersion);
  const modelVersionImmutable = immutableModelVersion(modelVersion, model);
  const apiKeyConfigured = Boolean(configured(input.apiKey)) && !placeholderCredential(input.apiKey);
  const transport = input.transport?.trim() || null;
  const missing: string[] = [];
  if (!parsed.valid) missing.push("合法端点");
  if (!apiKeyConfigured) missing.push("凭据");
  if (placeholderCredential(input.apiKey)) {
    input.issues.push({
      code: `${input.name}_placeholder_credential`, channel: input.name,
      message: `${input.name} 使用了占位/测试凭据；离线预检不得把它当作真实模型配置`
    });
  }
  if (!model) missing.push("模型名");
  if (!modelVersion) missing.push("不可变版本或权重摘要");
  else if (!modelVersionImmutable) {
    input.issues.push({
      code: `${input.name}_mutable_model_version`, channel: input.name,
      message: `${input.name} 的模型版本是可漂移别名；必须填写不可变版本、日期构建号或权重摘要`
    });
  }
  if (missing.length > 0) {
    input.issues.push({
      code: `${input.name}_incomplete`, channel: input.name,
      message: `${input.name} 缺少${missing.join("、")}`
    });
  }
  if (parsed.host && !input.allowedHosts.has(parsed.host)) {
    input.issues.push({
      code: `${input.name}_host_not_allowed`, channel: "network",
      message: `${input.name} 的端点主机未列入 MODEL_ACCEPTANCE_ALLOWED_HOSTS`
    });
  }
  if (parsed.host && isPublicModelHost(parsed.host)) {
    input.issues.push({
      code: `${input.name}_public_host_forbidden`, channel: "network",
      message: `${input.name} 的端点属于公网模型服务，D-03 本地验收禁止调用`
    });
  }
  return {
    configured: missing.length === 0 && modelVersionImmutable && Boolean(parsed.host && input.allowedHosts.has(parsed.host))
      && !isPublicModelHost(parsed.host ?? ""),
    endpoint: parsed.endpoint,
    host: parsed.host,
    model,
    modelVersion,
    modelVersionImmutable,
    apiKeyConfigured,
    transport
  };
}

export function assessModelAcceptanceEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  options: ModelAcceptanceAssessmentOptions = {}
): ModelAcceptancePreflight {
  const issues: ModelAcceptancePreflightIssue[] = [];
  const warnings: string[] = [];
  const allowedHosts = [...new Set((environment.MODEL_ACCEPTANCE_ALLOWED_HOSTS ?? "")
    .split(",").map((item) => item.trim().toLowerCase()).filter(Boolean))].sort();
  if (allowedHosts.length === 0) {
    issues.push({
      code: "endpoint_allowlist_missing", channel: "network",
      message: "必须显式填写 MODEL_ACCEPTANCE_ALLOWED_HOSTS，避免验收误连商家或公网备用通道"
    });
  }
  const allowed = new Set(allowedHosts);
  const researchEmbedding = inspectChannel({
    name: "research_embedding",
    baseUrl: environment.RESEARCH_EMBED_BASE_URL,
    apiKey: environment.RESEARCH_EMBED_API_KEY,
    model: environment.RESEARCH_EMBED_MODEL,
    modelVersion: environment.RESEARCH_EMBED_MODEL_VERSION,
    allowedHosts: allowed,
    issues
  });
  const knowledgeEmbedding = inspectChannel({
    name: "knowledge_embedding",
    baseUrl: environment.LLM_BASE_URL,
    apiKey: environment.LLM_API_KEY,
    model: environment.LLM_EMBED_MODEL,
    modelVersion: environment.LLM_EMBED_MODEL_VERSION,
    allowedHosts: allowed,
    issues
  });
  const generation = inspectChannel({
    name: "generation",
    baseUrl: environment.CUSTOM_LLM_BASE_URL,
    apiKey: environment.CUSTOM_LLM_API_KEY,
    model: environment.CUSTOM_LLM_MODEL,
    modelVersion: environment.CUSTOM_LLM_MODEL_VERSION,
    transport: environment.CUSTOM_LLM_TRANSPORT,
    allowedHosts: allowed,
    issues
  });
  const configuredTransport = generation.transport;
  if (!configuredTransport) {
    generation.configured = false;
    issues.push({ code: "generation_transport_missing", channel: "generation", message: "CUSTOM_LLM_TRANSPORT 必须显式声明，不能用默认协议猜测" });
  }
  const transport = configuredTransport || "";
  if (transport && !new Set(["openai_chat_completions", "openai_responses", "anthropic_messages"]).has(transport)) {
    generation.configured = false;
    issues.push({ code: "generation_transport_invalid", channel: "generation", message: "CUSTOM_LLM_TRANSPORT 不在受支持协议内" });
  }
  if (environment.WEB_SEARCH_ENDPOINT?.trim() || environment.WEB_SEARCH_API_KEY?.trim()) {
    issues.push({
      code: "external_search_not_disabled", channel: "network",
      message: "独占验收环境必须清空 WEB_SEARCH_ENDPOINT 和 WEB_SEARCH_API_KEY"
    });
  }
  if (environment.LLM_TOOL_PLANNING?.trim().toLowerCase() === "model") {
    issues.push({
      code: "model_tool_planning_enabled", channel: "network",
      message: "验收小集必须使用 rule 工具规划，避免额外旧模型调用"
    });
  }
  const sourceCommit = configured(environment.MODEL_ACCEPTANCE_SOURCE_COMMIT);
  if (!sourceCommit || !/^[a-f0-9]{40}$/i.test(sourceCommit)) {
    issues.push({
      code: "candidate_commit_missing", channel: "candidate",
      message: "必须用 MODEL_ACCEPTANCE_SOURCE_COMMIT 固定40位候选提交"
    });
  }
  const candidateGit = options.candidateGit;
  if (candidateGit) {
    if (!candidateGit.available || !candidateGit.head) {
      issues.push({
        code: "candidate_git_unavailable", channel: "candidate",
        message: "无法读取候选仓库的真实 Git HEAD，不能生成模型验收候选"
      });
    } else if (sourceCommit && sourceCommit.toLowerCase() !== candidateGit.head) {
      issues.push({
        code: "candidate_commit_mismatch", channel: "candidate",
        message: "MODEL_ACCEPTANCE_SOURCE_COMMIT 与当前仓库 HEAD 不一致"
      });
    }
    if (candidateGit.dirty === true) {
      issues.push({
        code: "candidate_worktree_dirty", channel: "candidate",
        message: "模型验收候选工作树存在未提交改动，必须冻结提交后再运行"
      });
    }
  }
  const knowledgeRuntimeSource = configured(environment.MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_SOURCE);
  const knowledgeRuntimeFingerprint = configured(environment.MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_FINGERPRINT);
  const expectedKnowledgeFingerprint = modelAcceptanceKnowledgeConfigFingerprint({
    endpoint: knowledgeEmbedding.endpoint,
    model: knowledgeEmbedding.model,
    modelVersion: knowledgeEmbedding.modelVersion
  });
  let knowledgeRuntimeConfigVerified = false;
  if (knowledgeRuntimeSource !== "site_settings.llm.config") {
    issues.push({
      code: "knowledge_runtime_config_source_missing", channel: "knowledge_embedding",
      message: "必须核对实际运行时 site_settings.llm.config，而不是只核对环境变量"
    });
  } else if (!knowledgeRuntimeFingerprint || !/^[a-f0-9]{64}$/i.test(knowledgeRuntimeFingerprint)) {
    issues.push({
      code: "knowledge_runtime_config_fingerprint_missing", channel: "knowledge_embedding",
      message: "缺少由实际运行时模型配置生成的64位指纹"
    });
  } else if (knowledgeRuntimeFingerprint.toLowerCase() !== expectedKnowledgeFingerprint) {
    issues.push({
      code: "knowledge_runtime_config_mismatch", channel: "knowledge_embedding",
      message: "数据库实际模型配置指纹与本次验收预检配置不一致"
    });
  } else {
    knowledgeRuntimeConfigVerified = true;
  }
  const extraProviderKeys = [
    "SILICONFLOW_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "CLAUDE_API_KEY"
  ].filter((name) => Boolean(configured(environment[name])));
  if (extraProviderKeys.length > 0) {
    issues.push({
      code: extraProviderKeys.length > 1
        ? "multiple_generation_provider_credentials"
        : "unrelated_provider_credentials_present",
      channel: "generation",
      message: extraProviderKeys.length > 1
        ? `验收环境同时配置了多个非选定模型供应商凭据：${extraProviderKeys.join(", ")}；必须全部清空后再运行`
        : `验收环境配置了非选定模型供应商凭据：${extraProviderKeys[0]}；必须清空后再运行`
    });
  }
  const configurationComplete = issues.length === 0
    && researchEmbedding.configured && knowledgeEmbedding.configured && generation.configured
    && knowledgeRuntimeConfigVerified;
  return {
    ok: configurationComplete,
    configurationComplete,
    status: configurationComplete ? "configuration_complete" : "configuration_incomplete",
    externalCallsMade: 0,
    sourceCommit: sourceCommit && /^[a-f0-9]{40}$/i.test(sourceCommit) ? sourceCommit.toLowerCase() : null,
    allowedHosts,
    channels: { researchEmbedding, knowledgeEmbedding, generation },
    candidate: {
      sourceCommit: sourceCommit && /^[a-f0-9]{40}$/i.test(sourceCommit) ? sourceCommit.toLowerCase() : null,
      head: candidateGit?.head ?? null,
      dirty: candidateGit?.dirty ?? null,
      verified: Boolean(candidateGit?.available && candidateGit.head && candidateGit.dirty === false
        && sourceCommit && sourceCommit.toLowerCase() === candidateGit.head)
    },
    knowledgeRuntimeConfig: {
      source: knowledgeRuntimeSource,
      fingerprint: knowledgeRuntimeFingerprint,
      expectedFingerprint: expectedKnowledgeFingerprint,
      verified: knowledgeRuntimeConfigVerified
    },
    configuration: { status: configurationComplete ? "complete" : "incomplete" },
    protocol: {
      status: "not_checked",
      externalCallsMade: 0,
      reason: "preflight 只检查配置和端点白名单，不发起网络请求；协议可用性必须由真实运行证据确认"
    },
    modelQuality: {
      status: "not_run",
      reason: "固定题集尚未在真实模型上执行，模拟服务、关键词回退和护栏输出不计入质量"
    },
    formalAcceptance: {
      status: "not_accepted",
      reason: "尚未取得约定问题集结果、人工/专家复核和正式签收"
    },
    issues,
    warnings
  };
}

function classifyHttpStatus(status: number): ModelAcceptanceFailureCategory {
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server_error";
  if (status === 408) return "timeout";
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  return "bad_request";
}

export function classifyModelAcceptanceFailure(error: unknown): {
  category: ModelAcceptanceFailureCategory;
  retryable: boolean;
} {
  if (error instanceof ResearchEmbeddingError) {
    return { category: error.category, retryable: error.retryable };
  }
  if (error instanceof LLMTransportHttpError) {
    const category = classifyHttpStatus(error.status);
    return { category, retryable: category === "rate_limit" || category === "server_error" || category === "timeout" };
  }
  if (error instanceof LLMTransportProtocolError) {
    return { category: "bad_response", retryable: false };
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (name === "AbortError" || /timeout|timed out/i.test(message)) return { category: "timeout", retryable: true };
  return { category: "network", retryable: true };
}

const LOCAL_GENERATION_DIALECTS: readonly LLMTransportDialect[] = [
  "openai_chat_completions",
  "openai_responses",
  "anthropic_messages"
];

type LocalProtocolScenario =
  | "success"
  | "embedding_auth"
  | "embedding_rate_limit"
  | "embedding_bad_response"
  | "embedding_timeout"
  | "generation_server_error"
  | "generation_bad_response"
  | "generation_stream_error"
  | "generation_missing_usage"
  | "generation_first_token_timeout"
  | "generation_total_timeout"
  | "generation_abort_signal";

type LocalUsage = NonNullable<LocalModelAcceptanceProtocolResult["channels"]["generation"]["dialects"][number]["nonStreaming"]["usage"]>;

function localResponse(body: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function localSseFrame(data: unknown, event?: string): string {
  return `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

/** A signal-aware in-memory SSE body; no socket or external URL is involved. */
function localSseResponse(
  frames: string[],
  signal: AbortSignal | null | undefined,
  delays: number[] = []
): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let removeAbortListener: (() => void) | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        removeAbortListener?.();
      };
      const abort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        controller.error(new DOMException("local protocol stream aborted", "AbortError"));
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      if (signal) {
        signal.addEventListener("abort", abort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", abort);
      }
      let index = 0;
      const emit = () => {
        if (settled) return;
        if (index >= frames.length) {
          settled = true;
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(frames[index]!));
        index += 1;
        timer = setTimeout(emit, delays[index] ?? 0);
      };
      timer = setTimeout(emit, delays[0] ?? 0);
    },
    cancel() {
      settled = true;
      if (timer) clearTimeout(timer);
      removeAbortListener?.();
    }
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const LOCAL_RESEARCH_EMBEDDING_KEY = "local-research-embedding-only";
const LOCAL_KNOWLEDGE_EMBEDDING_KEY = "local-knowledge-embedding-only";
const LOCAL_GENERATION_KEY = "local-generation-only";

function localEmbeddingConfig(baseUrl: string, model: string, apiKey: string, timeoutMs = 1_000): ResearchEmbeddingConfig {
  return {
    provider: "openai-compatible",
    baseUrl,
    apiKey,
    model,
    modelVersion: `${model}-weights-local-fixture-v1`,
    batchSize: 2,
    timeoutMs,
    maxAttempts: 1
  };
}

function localGenerationTarget(baseUrl: string, dialect: LLMTransportDialect): LLMTransportTarget {
  return {
    dialect,
    baseUrl,
    apiKey: LOCAL_GENERATION_KEY,
    model: `campus-${dialect}-local-fixture-v1`,
    includeStreamUsage: true
  };
}

function localUsage(dialect: LLMTransportDialect): LocalUsage {
  return {
    inputTokens: 11,
    outputTokens: 7,
    reasoningTokens: dialect === "anthropic_messages" ? 0 : 2,
    cacheReadTokens: 3,
    // The current Responses normalizer has no cache-write field in its
    // normalized contract; keep the fixture honest instead of inventing it.
    cacheWriteTokens: dialect === "openai_responses" ? 0 : 4
  };
}

function localNonStreamingPayload(
  dialect: LLMTransportDialect,
  model: string,
  missingUsage = false
): Record<string, unknown> {
  const usage = localUsage(dialect);
  if (dialect === "openai_chat_completions") {
    return {
      id: "local-protocol-request",
      model,
      choices: [{ message: { role: "assistant", content: "LOCAL_PROTOCOL_RESPONSE_OPENAI_CHAT" }, finish_reason: "stop" }],
      ...(missingUsage ? {} : { usage: {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
        completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
        cache_write_tokens: usage.cacheWriteTokens
      } })
    };
  }
  if (dialect === "openai_responses") {
    return {
      id: "local-protocol-response",
      model,
      status: "completed",
      output: [{ type: "message", status: "completed", content: [{ type: "output_text", text: "LOCAL_PROTOCOL_RESPONSE_OPENAI_RESPONSES" }] }],
      ...(missingUsage ? {} : { usage: {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        input_tokens_details: { cached_tokens: usage.cacheReadTokens },
        output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
        cache_write_tokens: usage.cacheWriteTokens
      } })
    };
  }
  return {
    id: "local-protocol-message",
    model,
    role: "assistant",
    type: "message",
    content: [{ type: "text", text: "LOCAL_PROTOCOL_RESPONSE_ANTHROPIC" }],
    stop_reason: "end_turn",
    ...(missingUsage ? {} : { usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadTokens,
      cache_creation_input_tokens: usage.cacheWriteTokens
    } })
  };
}

function localStreamingFrames(dialect: LLMTransportDialect, model: string, streamError = false, missingUsage = false): string[] {
  if (streamError) return [localSseFrame({ type: "error", error: { type: "invalid_request_error" } }, "error")];
  const usage = localUsage(dialect);
  if (dialect === "openai_chat_completions") {
    return [
      localSseFrame({ model, choices: [{ delta: { reasoning_content: "LOCAL_REASONING" }, finish_reason: null }] }),
      localSseFrame({ model, choices: [{ delta: { content: "LOCAL_PROTOCOL_STREAM_CHAT" }, finish_reason: null }] }),
      localSseFrame({ model, choices: [{ delta: {}, finish_reason: "stop" }], ...(missingUsage ? {} : { usage: {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
        completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
        cache_write_tokens: usage.cacheWriteTokens
      } }) }),
      localSseFrame("[DONE]")
    ];
  }
  if (dialect === "openai_responses") {
    return [
      localSseFrame({ type: "response.reasoning_summary_text.delta", delta: "LOCAL_REASONING" }),
      localSseFrame({ type: "response.output_text.delta", delta: "LOCAL_PROTOCOL_STREAM_RESPONSES" }),
      localSseFrame({ type: "response.completed", response: {
        model, status: "completed", ...(missingUsage ? {} : { usage: {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          input_tokens_details: { cached_tokens: usage.cacheReadTokens },
          output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
          cache_write_tokens: usage.cacheWriteTokens
        } })
      } })
    ];
  }
  return [
    localSseFrame({ type: "message_start", message: {
      id: "local-protocol-message", type: "message", role: "assistant", model,
      usage: missingUsage ? undefined : { input_tokens: usage.inputTokens, output_tokens: 0, cache_read_input_tokens: usage.cacheReadTokens }
    } }, "message_start"),
    localSseFrame({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "LOCAL_REASONING" } }, "content_block_delta"),
    localSseFrame({ type: "content_block_delta", delta: { type: "text_delta", text: "LOCAL_PROTOCOL_STREAM_ANTHROPIC" } }, "content_block_delta"),
    localSseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" }, ...(missingUsage ? {} : { usage: {
      input_tokens: 0,
      output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadTokens,
      cache_creation_input_tokens: usage.cacheWriteTokens
    } }) }, "message_delta"),
    localSseFrame({ type: "message_stop" }, "message_stop")
  ];
}

function localStreamDelays(scenario: LocalProtocolScenario, frames: string[]): number[] {
  if (scenario === "generation_first_token_timeout") return [40, ...frames.slice(1).map(() => 0)];
  if (scenario === "generation_abort_signal") return [0, 0, 0, 100, ...frames.slice(4).map(() => 0)];
  return frames.map(() => 0);
}

async function collectLocalGenerationStream(input: {
  target: LLMTransportTarget;
  fetch: typeof fetch;
  firstTokenTimeoutMs?: number;
  totalTimeoutMs?: number;
  abortAfterFirstText?: boolean;
}): Promise<LLMTransportStreamEvent[]> {
  const controller = new AbortController();
  const events: LLMTransportStreamEvent[] = [];
  let firstTokenTimer: ReturnType<typeof setTimeout> | undefined;
  const totalTimer = setTimeout(() => controller.abort(), input.totalTimeoutMs ?? 1_000);
  let firstContentSeen = false;
  const clearFirstTokenTimer = () => {
    if (firstTokenTimer) clearTimeout(firstTokenTimer);
    firstTokenTimer = undefined;
  };
  const iterator = streamLLMTransport({
    target: input.target,
    messages: [{ role: "system", content: "只返回协议夹具结果" }, { role: "user", content: "检查生成协议" }],
    temperature: 0,
    maxTokens: 64,
    fetch: input.fetch,
    signal: controller.signal
  })[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      const event = next.value;
      events.push(event);
      if (event.type === "metadata") {
        clearFirstTokenTimer();
        firstTokenTimer = setTimeout(() => controller.abort(), input.firstTokenTimeoutMs ?? 1_000);
      } else if ((event.type === "text_delta" || event.type === "reasoning_delta") && !firstContentSeen) {
        firstContentSeen = true;
        clearFirstTokenTimer();
      }
      if (input.abortAfterFirstText && event.type === "text_delta") controller.abort();
    }
    return events;
  } finally {
    clearTimeout(totalTimer);
    clearFirstTokenTimer();
    await iterator.return?.(undefined);
  }
}

async function completeWithAcceptanceTimeout(
  target: LLMTransportTarget,
  fetch: typeof globalThis.fetch,
  totalTimeoutMs: number
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), totalTimeoutMs);
  try {
    return await completeLLMTransport({
      target,
      messages: [{ role: "user", content: "触发总超时" }],
      temperature: 0,
      maxTokens: 64,
      fetch,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

function assertLocalUsage(actual: LocalUsage | null, expected: LocalUsage, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new LLMTransportProtocolError("invalid_response");
  }
}

async function assertLocalStreamingUsage(input: {
  target: LLMTransportTarget;
  fetch: typeof fetch;
}): Promise<void> {
  const events = await collectLocalGenerationStream(input);
  const done = events.find((event): event is Extract<LLMTransportStreamEvent, { type: "done" }> => event.type === "done");
  assertLocalUsage(done?.usage ?? null, localUsage(input.target.dialect), `${input.target.dialect} 流式`);
}

/**
 * Exercises all configured generation dialects with an in-memory transport.
 * It proves wire requests, non-stream/stream normalization, usage, timeout,
 * cancellation and error mapping; it deliberately does not score semantics.
 */
export async function runLocalModelAcceptanceProtocol(): Promise<LocalModelAcceptanceProtocolResult> {
  let scenario: LocalProtocolScenario = "success";
  let localRequestsMade = 0;
  let loopbackRequestsMade = 0;
  const requestCounts = { researchEmbedding: 0, knowledgeEmbedding: 0, generation: 0 };
  const checks: string[] = [];
  const failureClassification: LocalModelAcceptanceProtocolResult["failureClassification"] = [];
  const localFetch: typeof fetch = async (input, init) => {
    localRequestsMade += 1;
    const url = String(input);
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" || parsedUrl.hostname !== "127.0.0.1"
      || !parsedUrl.pathname.includes("/model-acceptance/")) {
      throw new Error("local protocol attempted an external URL");
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    const signal = init?.signal;
    if (init?.method !== "POST" || init?.headers === undefined || body.model === undefined) {
      return localResponse({ error: "invalid local protocol request" }, 400);
    }
    if (url.endsWith("/embeddings")) {
      const channel = url.includes("research-embedding") ? "researchEmbedding" : "knowledgeEmbedding";
      requestCounts[channel] += 1;
      if (scenario === "embedding_auth") return localResponse({ error: "auth" }, 401);
      if (scenario === "embedding_rate_limit") return localResponse({ error: "rate_limit" }, 429);
      if (scenario === "embedding_bad_response") return localResponse({ data: [{ index: 0, embedding: [0, 0] }] });
      if (scenario === "embedding_timeout") {
        return await new Promise<Response>((_, reject) => {
          if (signal?.aborted) {
            reject(new DOMException("local embedding timeout", "AbortError"));
            return;
          }
          signal?.addEventListener("abort", () => reject(new DOMException("local embedding timeout", "AbortError")), { once: true });
        });
      }
      const inputs = Array.isArray(body.input) ? body.input : [];
      const expectedKey = channel === "researchEmbedding"
        ? LOCAL_RESEARCH_EMBEDDING_KEY
        : LOCAL_KNOWLEDGE_EMBEDDING_KEY;
      if (body.input === undefined || inputs.length === 0 || headers.get("authorization") !== `Bearer ${expectedKey}`) {
        return localResponse({ error: "invalid local protocol request" }, 400);
      }
      return localResponse({
        data: inputs.map((_, index) => ({ index: inputs.length - index - 1, embedding: [index + 1, 0.5] }))
      });
    }

    const dialect: LLMTransportDialect | null = url.endsWith("/chat/completions")
      ? "openai_chat_completions"
      : url.endsWith("/responses")
        ? "openai_responses"
        : url.endsWith("/messages")
          ? "anthropic_messages"
          : null;
    if (!dialect) return localResponse({ error: "unknown local protocol endpoint" }, 404);
    requestCounts.generation += 1;
    const authenticated = dialect === "anthropic_messages"
      ? headers.get("x-api-key") === LOCAL_GENERATION_KEY && headers.get("anthropic-version") === "2023-06-01"
      : headers.get("authorization") === `Bearer ${LOCAL_GENERATION_KEY}`;
    const validMessages = dialect === "openai_responses"
      ? Array.isArray(body.input)
      : Array.isArray(body.messages);
    if (!authenticated || !validMessages || typeof body.stream !== "boolean") {
      return localResponse({ error: "invalid local protocol request" }, 400);
    }
    if (scenario === "generation_server_error") return localResponse({ error: "server_error" }, 500);
    if (scenario === "generation_total_timeout") {
      return await new Promise<Response>((_, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("local total timeout", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new DOMException("local total timeout", "AbortError")), { once: true });
      });
    }
    if (body.stream === true) {
      if (scenario === "generation_bad_response") return localSseResponse([localSseFrame("{")], signal);
      return localSseResponse(
        localStreamingFrames(
          dialect,
          String(body.model),
          scenario === "generation_stream_error",
          scenario === "generation_missing_usage"
        ),
        signal,
        localStreamDelays(scenario, localStreamingFrames(dialect, String(body.model)))
      );
    }
    if (scenario === "generation_bad_response") return new Response("{", { status: 200, headers: { "content-type": "application/json" } });
    return localResponse(localNonStreamingPayload(dialect, String(body.model), scenario === "generation_missing_usage"));
  };

  const server = createServer(async (request, response) => {
    loopbackRequestsMade += 1;
    const requestController = new AbortController();
    const abortOnClientClose = () => {
      if (!response.writableEnded) requestController.abort();
    };
    response.once("close", abortOnClientClose);
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const value = Buffer.from(chunk);
        bytes += value.length;
        if (bytes > 128 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(value);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(",") : value);
      }
      const host = request.headers.host ?? "127.0.0.1";
      const fixtureResponse = await localFetch(`http://${host}${request.url ?? "/"}`, {
        method: request.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined,
        signal: requestController.signal
      });
      if (response.writableEnded) return;
      response.writeHead(fixtureResponse.status, Object.fromEntries(fixtureResponse.headers.entries()));
      if (!fixtureResponse.body) {
        response.end();
        return;
      }
      const reader = fixtureResponse.body.getReader();
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          if (!response.write(Buffer.from(next.value))) await once(response, "drain");
        }
      } finally {
        reader.releaseLock();
      }
      if (!response.writableEnded) response.end();
    } catch {
      if (!response.writableEnded) response.destroy();
    } finally {
      response.removeListener("close", abortOnClientClose);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("local model acceptance loopback server failed to start");
  const loopbackBaseUrl = `http://127.0.0.1:${address.port}/model-acceptance`;
  try {

  const embeddingChannels = [
    {
      name: "researchEmbedding" as const,
      baseUrl: `${loopbackBaseUrl}/research-embedding/v1`,
      apiKey: LOCAL_RESEARCH_EMBEDDING_KEY,
      model: "campus-bge-research-local-fixture-v1"
    },
    {
      name: "knowledgeEmbedding" as const,
      baseUrl: `${loopbackBaseUrl}/knowledge-embedding/v1`,
      apiKey: LOCAL_KNOWLEDGE_EMBEDDING_KEY,
      model: "campus-bge-knowledge-local-fixture-v1"
    }
  ];
  for (const channel of embeddingChannels) {
    const result = await embedResearchTexts(["协议夹具文本甲", "协议夹具文本乙"], {
      config: localEmbeddingConfig(channel.baseUrl, channel.model, channel.apiKey),
      dependencies: { fetch: nativeFetch }
    });
    if (result.dimensions !== 2 || JSON.stringify(result.vectors) !== JSON.stringify([[2, 0.5], [1, 0.5]])) {
      throw new Error(`${channel.name} 本地协议响应未保持批次顺序或维度合同`);
    }
    checks.push(`${channel.name}:request-auth-model-input-response-order-dimensions`);
  }
  checks.push("channel-credentials:research-knowledge-generation-isolated");

  const generationResults: LocalModelAcceptanceProtocolResult["channels"]["generation"]["dialects"] = [];
  for (const dialect of LOCAL_GENERATION_DIALECTS) {
    scenario = "success";
    const target = localGenerationTarget(`${loopbackBaseUrl}/generation/v1`, dialect);
    const generation = await completeLLMTransport({
      target,
      messages: [{ role: "system", content: "只返回协议夹具结果" }, { role: "user", content: "检查生成协议" }],
      temperature: 0,
      maxTokens: 64,
      fetch: nativeFetch
    });
    const expectedContent = dialect === "openai_chat_completions"
      ? "LOCAL_PROTOCOL_RESPONSE_OPENAI_CHAT"
      : dialect === "openai_responses"
        ? "LOCAL_PROTOCOL_RESPONSE_OPENAI_RESPONSES"
        : "LOCAL_PROTOCOL_RESPONSE_ANTHROPIC";
    const expectedUsage = localUsage(dialect);
    if (generation.content !== expectedContent || generation.finishReason !== "stop") {
      throw new Error(`${dialect} 非流式响应未满足内容或终止原因合同`);
    }
    assertLocalUsage(generation.usage, expectedUsage, `${dialect} 非流式`);
    const streamEvents = await collectLocalGenerationStream({ target, fetch: nativeFetch });
    const text = streamEvents.filter((event) => event.type === "text_delta").map((event) => event.text).join("");
    const reasoning = streamEvents.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("");
    const done = streamEvents.find((event): event is Extract<LLMTransportStreamEvent, { type: "done" }> => event.type === "done");
    const expectedStreamText = dialect === "openai_chat_completions"
      ? "LOCAL_PROTOCOL_STREAM_CHAT"
      : dialect === "openai_responses"
        ? "LOCAL_PROTOCOL_STREAM_RESPONSES"
        : "LOCAL_PROTOCOL_STREAM_ANTHROPIC";
    if (!done || text !== expectedStreamText || reasoning !== "LOCAL_REASONING" || done.finishReason !== "stop") {
      throw new Error(`${dialect} 流式事件未满足文本、推理或终止原因合同`);
    }
    assertLocalUsage(done.usage, expectedUsage, `${dialect} 流式`);
    generationResults.push({
      dialect,
      nonStreaming: { content: generation.content ?? "", finishReason: generation.finishReason, usage: generation.usage },
      streaming: { text, reasoning, finishReason: done.finishReason, usage: done.usage }
    });
    checks.push(`${dialect}:non-stream-stream-events-usage-auth-and-normalization`);
  }

  const expectedFailures: Array<{
    label: string;
    scenario: LocalProtocolScenario;
    expected: ModelAcceptanceFailureCategory;
    run: () => Promise<unknown>;
  }> = [
    {
      label: "embedding_auth", scenario: "embedding_auth", expected: "auth",
      run: () => embedResearchTexts(["失败分类鉴权"], { config: localEmbeddingConfig(`${loopbackBaseUrl}/research-embedding/v1`, "failure-model", LOCAL_RESEARCH_EMBEDDING_KEY), dependencies: { fetch: nativeFetch } })
    },
    {
      label: "embedding_rate_limit", scenario: "embedding_rate_limit", expected: "rate_limit",
      run: () => embedResearchTexts(["失败分类限流"], { config: localEmbeddingConfig(`${loopbackBaseUrl}/research-embedding/v1`, "failure-model", LOCAL_RESEARCH_EMBEDDING_KEY), dependencies: { fetch: nativeFetch } })
    },
    {
      label: "embedding_bad_response", scenario: "embedding_bad_response", expected: "bad_response",
      run: () => embedResearchTexts(["失败分类坏响应"], { config: localEmbeddingConfig(`${loopbackBaseUrl}/research-embedding/v1`, "failure-model", LOCAL_RESEARCH_EMBEDDING_KEY), dependencies: { fetch: nativeFetch } })
    },
    {
      label: "embedding_timeout", scenario: "embedding_timeout", expected: "timeout",
      run: () => embedResearchTexts(["失败分类超时"], {
        config: localEmbeddingConfig(`${loopbackBaseUrl}/research-embedding/v1`, "failure-model", LOCAL_RESEARCH_EMBEDDING_KEY, 5),
        dependencies: { fetch: nativeFetch }
      })
    }
  ];
  for (const dialect of LOCAL_GENERATION_DIALECTS) {
    const target = localGenerationTarget(`${loopbackBaseUrl}/generation/v1`, dialect);
    expectedFailures.push(
      {
        label: `generation_server_error:${dialect}`,
        scenario: "generation_server_error",
        expected: "server_error",
        run: () => completeLLMTransport({ target, messages: [{ role: "user", content: "失败分类服务错误" }], temperature: 0, maxTokens: 64, fetch: nativeFetch })
      },
      {
        label: `generation_bad_response:${dialect}`,
        scenario: "generation_bad_response",
        expected: "bad_response",
        run: () => completeLLMTransport({ target, messages: [{ role: "user", content: "失败分类坏响应" }], temperature: 0, maxTokens: 64, fetch: nativeFetch })
      },
      {
        label: `generation_stream_error:${dialect}`,
        scenario: "generation_stream_error",
        expected: "bad_response",
        run: () => collectLocalGenerationStream({ target, fetch: nativeFetch })
      },
      {
        label: `generation_missing_usage:${dialect}`,
        scenario: "generation_missing_usage",
        expected: "bad_response",
        run: async () => {
          const result = await completeLLMTransport({
            target,
            messages: [{ role: "user", content: "usage 必填合同" }],
            temperature: 0,
            maxTokens: 64,
            fetch: nativeFetch
          });
          assertLocalUsage(result.usage, localUsage(dialect), `${dialect} 非流式`);
          await assertLocalStreamingUsage({ target, fetch: nativeFetch });
        }
      }
    );
  }
  expectedFailures.push(
    {
      label: "generation_first_token_timeout", scenario: "generation_first_token_timeout", expected: "timeout",
      run: () => collectLocalGenerationStream({
        target: localGenerationTarget(`${loopbackBaseUrl}/generation/v1`, "openai_responses"),
        fetch: nativeFetch,
        firstTokenTimeoutMs: 5,
        totalTimeoutMs: 500
      })
    },
    {
      label: "generation_total_timeout", scenario: "generation_total_timeout", expected: "timeout",
      run: () => completeWithAcceptanceTimeout(
        localGenerationTarget(`${loopbackBaseUrl}/generation/v1`, "openai_chat_completions"), nativeFetch, 5
      )
    },
    {
      label: "generation_abort_signal", scenario: "generation_abort_signal", expected: "timeout",
      run: () => collectLocalGenerationStream({
        target: localGenerationTarget(`${loopbackBaseUrl}/generation/v1`, "anthropic_messages"),
        fetch: nativeFetch,
        totalTimeoutMs: 500,
        abortAfterFirstText: true
      })
    }
  );
  for (const item of expectedFailures) {
    scenario = item.scenario;
    try {
      await item.run();
      throw new Error(`${item.label} 未产生预期失败`);
    } catch (error) {
      const classified = classifyModelAcceptanceFailure(error);
      if (classified.category !== item.expected) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        throw new Error(`${item.label} 被错误分类为 ${classified.category}（${detail}）`);
      }
      failureClassification.push({ scenario: item.label, ...classified, expected: item.expected });
    }
  }

  return {
    status: "protocol_pass",
    protocolVersion: "0915-model-acceptance-protocol.v1",
    localFixture: true,
    externalCallsMade: 0,
    loopbackRequestsMade,
    localRequestsMade,
    semanticQualityValidated: false,
    formalAcceptance: false,
    acceptanceBoundary: {
      configuration: "not_evaluated",
      protocol: "pass_local_fixture_only",
      modelQuality: "not_run",
      formalAcceptance: "not_accepted"
    },
    channels: {
      researchEmbedding: { status: "passed", requests: requestCounts.researchEmbedding, dimensions: 2 },
      knowledgeEmbedding: { status: "passed", requests: requestCounts.knowledgeEmbedding, dimensions: 2 },
      generation: { status: "passed", requests: requestCounts.generation, dialects: generationResults }
    },
    checks,
    failureClassification,
    warnings: [
      "本结果只验证127.0.0.1回环HTTP中的三种模型协议请求、非流式/流式响应、usage、失败分类、分级超时和AbortSignal取消，不证明真实模型、向量语义质量、来源正确性或硬件性能",
      "本结果未执行关键词检索回退；任何 keyword_fallback 只能作为降级记录，不能计入语义质量通过"
    ]
  };
  } finally {
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }
}

type CaseStatus = "not_run";

export function createModelAcceptanceRunTemplate(
  fixture: ModelAcceptanceFixtureSummary,
  preflight: ModelAcceptancePreflight,
  now = new Date()
) {
  const cases = (ids: string[]) => ids.map((id) => ({ id, status: "not_run" as CaseStatus, attempts: [] as unknown[] }));
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    datasetVersion: fixture.datasetVersion,
    fixtureFingerprint: fixture.fixtureFingerprint,
    createdAt: now.toISOString(),
    status: preflight.configurationComplete ? "not_run" : "blocked",
    formalAcceptance: false,
    candidate: {
      sourceCommit: preflight.sourceCommit,
      dirty: preflight.candidate.dirty
    },
    preflight,
    acceptanceBoundary: {
      configuration: preflight.configuration.status,
      protocol: preflight.protocol.status,
      modelQuality: preflight.modelQuality.status,
      formalAcceptance: preflight.formalAcceptance.status
    },
    actualIds: {
      actors: {}, projects: {}, corpora: {}, documents: {}, sources: {}, snapshots: {}, chunks: {}, chatDocuments: {}
    },
    indexSteps: cases(fixture.caseIds.indexSteps),
    retrieval: cases(fixture.caseIds.retrieval),
    conversations: fixture.caseIds.conversations.map((id) => ({
      id,
      status: "not_run" as CaseStatus,
      turns: cases(fixture.caseIds.conversationTurns.filter((turn) => turn.startsWith(`${id}-`)))
    })),
    noEvidence: cases(fixture.caseIds.noEvidence),
    sourceAccess: cases(fixture.caseIds.sourceAccess),
    summary: {
      executed: 0,
      passed: null,
      failed: null,
      blocked: preflight.ok ? 0 : fixture.caseIds.indexSteps.length + fixture.caseIds.retrieval.length
        + fixture.caseIds.conversationTurns.length + fixture.caseIds.noEvidence.length + fixture.caseIds.sourceAccess.length,
      keywordFallback: null,
      humanReviewed: false,
      expertSigned: false
    }
  };
}
