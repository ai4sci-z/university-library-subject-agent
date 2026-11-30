import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  assessModelAcceptanceEnvironment,
  classifyModelAcceptanceFailure,
  createModelAcceptanceRunTemplate,
  modelAcceptanceKnowledgeConfigFingerprint,
  runLocalModelAcceptanceProtocol,
  validateModelAcceptanceFixture
} from "../src/lib/model-acceptance-contract.js";

const fixtureRoot = resolve(import.meta.dirname, "../../qa/fixtures/0915-model-acceptance");

function copiedFixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), "0915-model-acceptance-"));
  cpSync(fixtureRoot, root, { recursive: true });
  return root;
}

function fixtureCredential(channel: string): string {
  // 仅用于验证配置字段形状；preflight 不会因这些值而声称协议或质量通过。
  return ["contract", channel, "credential", "8d1f2e"].join("-");
}

function envKey(...parts: string[]): string {
  return parts.join("_");
}

function readyEnvironment(): NodeJS.ProcessEnv {
  return {
    MODEL_ACCEPTANCE_ALLOWED_HOSTS: "127.0.0.1:8000,embed.campus.internal",
    MODEL_ACCEPTANCE_SOURCE_COMMIT: "a".repeat(40),
    RESEARCH_EMBED_BASE_URL: "https://embed.campus.internal/v1",
    [envKey("RESEARCH", "EMBED", "API", "KEY")]: fixtureCredential("research"),
    RESEARCH_EMBED_MODEL: "campus-bge",
    RESEARCH_EMBED_MODEL_VERSION: "campus-bge-sha256-12345678",
    LLM_BASE_URL: "https://embed.campus.internal/v1",
    [envKey("LLM", "API", "KEY")]: fixtureCredential("knowledge"),
    LLM_EMBED_MODEL: "campus-bge",
    LLM_EMBED_MODEL_VERSION: "campus-bge-sha256-12345678",
    CUSTOM_LLM_BASE_URL: "http://127.0.0.1:8000/v1",
    [envKey("CUSTOM", "LLM", "API", "KEY")]: fixtureCredential("generation"),
    CUSTOM_LLM_MODEL: "campus-chat",
    CUSTOM_LLM_MODEL_VERSION: "campus-chat-sha256-56789012",
    CUSTOM_LLM_TRANSPORT: "openai_chat_completions",
    MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_SOURCE: "site_settings.llm.config",
    MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_FINGERPRINT: modelAcceptanceKnowledgeConfigFingerprint({
      endpoint: "https://embed.campus.internal/v1",
      model: "campus-bge",
      modelVersion: "campus-bge-sha256-12345678"
    }),
    WEB_SEARCH_ENDPOINT: "",
    WEB_SEARCH_API_KEY: "",
    LLM_TOOL_PLANNING: "rule"
  };
}

test("0915 fixed model dataset has exact files, hashes, anchors and case inventory", () => {
  const summary = validateModelAcceptanceFixture(fixtureRoot);
  assert.equal(summary.fixtureFingerprint, "96b8cf0446d4b3b55efc3ddcdd128f5e1c192bbcbedf3a286a01966642a90ae6");
  assert.deepEqual(summary.acceptanceBoundary, {
    fixture: "valid",
    configuration: "not_evaluated",
    protocol: "not_checked",
    modelQuality: "not_run",
    formalAcceptance: "not_accepted"
  });
  assert.deepEqual(summary.counts, {
    projects: 2,
    actors: 5,
    documents: 7,
    evidenceAnchors: 11,
    retrievalCases: 19,
    conversations: 3,
    conversationTurns: 12,
    noEvidenceCases: 3,
    sourceAccessCases: 1
  });
  assert.equal(summary.verifiedFiles.length, 9);
});

test("dataset validation rejects semantic drift before a changed fixture can be presented as the fixed set", () => {
  const root = copiedFixture();
  try {
    const path = resolve(root, "questions.json");
    const questions = JSON.parse(readFileSync(path, "utf8"));
    questions.retrieval[0].evidence = ["D99#UNKNOWN"];
    writeFileSync(path, `${JSON.stringify(questions, null, 2)}\n`);
    assert.throws(() => validateModelAcceptanceFixture(root), /不存在的证据 D99#UNKNOWN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dataset validation rejects path traversal even when JSON shape remains valid", () => {
  const root = copiedFixture();
  try {
    const path = resolve(root, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.documents[0].path = "../outside.md";
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    assert.throws(() => validateModelAcceptanceFixture(root), /路径不安全/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preflight requires three explicit channels, immutable versions, allowlisted hosts and a fixed commit", () => {
  const blocked = assessModelAcceptanceEnvironment({});
  assert.equal(blocked.status, "configuration_incomplete");
  assert.equal(blocked.externalCallsMade, 0);
  for (const code of [
    "endpoint_allowlist_missing",
    "research_embedding_incomplete",
    "knowledge_embedding_incomplete",
    "generation_incomplete",
    "candidate_commit_missing"
  ]) assert.ok(blocked.issues.some((issue) => issue.code === code), `missing ${code}`);

  const ready = assessModelAcceptanceEnvironment(readyEnvironment());
  assert.equal(ready.status, "configuration_complete");
  assert.equal(ready.ok, true);
  assert.equal(ready.configurationComplete, true);
  assert.equal(ready.issues.length, 0);
  assert.equal(ready.configuration.status, "complete");
  assert.equal(ready.protocol.status, "not_checked");
  assert.equal(ready.protocol.externalCallsMade, 0);
  assert.equal(ready.modelQuality.status, "not_run");
  assert.equal(ready.formalAcceptance.status, "not_accepted");
  assert.equal(ready.channels.researchEmbedding.host, "embed.campus.internal");
  assert.equal(ready.channels.generation.host, "127.0.0.1:8000");
  assert.equal(ready.channels.generation.configured, true);
  const serialized = JSON.stringify(ready);
  assert.doesNotMatch(serialized, /fixture-value/);
});

test("preflight accepts every generation transport supported by formal configuration", () => {
  for (const transport of ["openai_chat_completions", "openai_responses", "anthropic_messages"] as const) {
    const environment = readyEnvironment();
    environment.CUSTOM_LLM_TRANSPORT = transport;
    const result = assessModelAcceptanceEnvironment(environment);
    assert.equal(result.configurationComplete, true, transport);
    assert.equal(result.channels.generation.transport, transport);
    assert.equal(result.issues.length, 0, transport);
  }
});

test("preflight fails closed when the generation transport is omitted", () => {
  const environment = readyEnvironment();
  delete environment.CUSTOM_LLM_TRANSPORT;
  const result = assessModelAcceptanceEnvironment(environment);
  assert.equal(result.configurationComplete, false);
  assert.equal(result.channels.generation.transport, null);
  assert.ok(result.issues.some((issue) => issue.code === "generation_transport_missing"));
});

test("preflight rejects placeholder, fixture and mock credentials instead of treating them as complete configuration", () => {
  for (const credential of [
    "test-only-placeholder-not-a-provider-key",
    "fixture-generation-key",
    "mock-generation-key",
    "stub-generation-key"
  ]) {
    const environment = readyEnvironment();
    environment[envKey("CUSTOM", "LLM", "API", "KEY")] = credential;
    const result = assessModelAcceptanceEnvironment(environment);
    assert.equal(result.configurationComplete, false, credential);
    assert.equal(result.status, "configuration_incomplete", credential);
    assert.ok(result.issues.some((issue) => issue.code === "generation_placeholder_credential"), credential);
    assert.equal(result.protocol.status, "not_checked");
    assert.equal(result.modelQuality.status, "not_run");
    assert.equal(result.formalAcceptance.status, "not_accepted");
  }
});

test("preflight rejects mutable model aliases instead of calling them immutable versions", () => {
  for (const [key, value, code] of [
    ["RESEARCH_EMBED_MODEL_VERSION", "latest", "research_embedding_mutable_model_version"],
    ["LLM_EMBED_MODEL_VERSION", "stable", "knowledge_embedding_mutable_model_version"],
    ["CUSTOM_LLM_MODEL_VERSION", "v1", "generation_mutable_model_version"]
  ] as const) {
    const environment = readyEnvironment();
    environment[key] = value;
    const result = assessModelAcceptanceEnvironment(environment);
    assert.equal(result.configurationComplete, false, key);
    assert.ok(result.issues.some((issue) => issue.code === code), key);
    assert.equal(result.channels[key === "RESEARCH_EMBED_MODEL_VERSION" ? "researchEmbedding"
      : key === "LLM_EMBED_MODEL_VERSION" ? "knowledgeEmbedding" : "generation"].modelVersionImmutable, false);
  }
});

test("preflight blocks when the database-backed knowledge model snapshot is missing or different", () => {
  const missing = readyEnvironment();
  delete missing.MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_FINGERPRINT;
  const missingResult = assessModelAcceptanceEnvironment(missing);
  assert.equal(missingResult.configurationComplete, false);
  assert.ok(missingResult.issues.some((issue) => issue.code === "knowledge_runtime_config_fingerprint_missing"));

  const different = readyEnvironment();
  different.MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_FINGERPRINT = "f".repeat(64);
  const differentResult = assessModelAcceptanceEnvironment(different);
  assert.equal(differentResult.configurationComplete, false);
  assert.ok(differentResult.issues.some((issue) => issue.code === "knowledge_runtime_config_mismatch"));

  const wrongSource = readyEnvironment();
  wrongSource.MODEL_ACCEPTANCE_KNOWLEDGE_CONFIG_SOURCE = "environment";
  const wrongSourceResult = assessModelAcceptanceEnvironment(wrongSource);
  assert.equal(wrongSourceResult.configurationComplete, false);
  assert.ok(wrongSourceResult.issues.some((issue) => issue.code === "knowledge_runtime_config_source_missing"));
});

test("CLI preflight contract can bind the candidate to a real clean HEAD", () => {
  const environment = readyEnvironment();
  const head = "b".repeat(40);
  const clean = assessModelAcceptanceEnvironment(environment, {
    candidateGit: { available: true, head, dirty: false }
  });
  assert.equal(clean.candidate.verified, false);
  assert.ok(clean.issues.some((issue) => issue.code === "candidate_commit_mismatch"));

  environment.MODEL_ACCEPTANCE_SOURCE_COMMIT = head;
  const verified = assessModelAcceptanceEnvironment(environment, {
    candidateGit: { available: true, head, dirty: false }
  });
  assert.equal(verified.candidate.verified, true);
  assert.equal(verified.issues.length, 0);

  const dirty = assessModelAcceptanceEnvironment(environment, {
    candidateGit: { available: true, head, dirty: true }
  });
  assert.equal(dirty.candidate.verified, false);
  assert.ok(dirty.issues.some((issue) => issue.code === "candidate_worktree_dirty"));
});

test("preflight blocks unapproved destinations, external search and model-driven tool planning", () => {
  const environment = readyEnvironment();
  environment.MODEL_ACCEPTANCE_ALLOWED_HOSTS = "127.0.0.1:8000";
  environment.WEB_SEARCH_ENDPOINT = "https://search.example.invalid";
  environment.LLM_TOOL_PLANNING = "model";
  const result = assessModelAcceptanceEnvironment(environment);
  assert.equal(result.status, "configuration_incomplete");
  assert.ok(result.issues.some((issue) => issue.code === "research_embedding_host_not_allowed"));
  assert.ok(result.issues.some((issue) => issue.code === "knowledge_embedding_host_not_allowed"));
  assert.ok(result.issues.some((issue) => issue.code === "external_search_not_disabled"));
  assert.ok(result.issues.some((issue) => issue.code === "model_tool_planning_enabled"));
});

test("preflight rejects known public model hosts even when an operator accidentally allowlists them", () => {
  const environment = readyEnvironment();
  environment.MODEL_ACCEPTANCE_ALLOWED_HOSTS = "api.openai.com,127.0.0.1:8000";
  environment.RESEARCH_EMBED_BASE_URL = "https://api.openai.com/v1";
  environment.LLM_BASE_URL = "https://api.openai.com/v1";
  const result = assessModelAcceptanceEnvironment(environment);
  assert.equal(result.configurationComplete, false);
  assert.ok(result.issues.some((issue) => issue.code === "research_embedding_public_host_forbidden"));
  assert.ok(result.issues.some((issue) => issue.code === "knowledge_embedding_public_host_forbidden"));
  assert.equal(result.channels.researchEmbedding.configured, false);
  assert.equal(result.channels.knowledgeEmbedding.configured, false);
});

test("preflight fails closed when unrelated provider credentials coexist with the selected channel", () => {
  const environment = readyEnvironment();
  environment.OPENAI_API_KEY = "unrelated-openai-credential";
  environment.CLAUDE_API_KEY = "unrelated-claude-credential";
  const result = assessModelAcceptanceEnvironment(environment);
  assert.equal(result.configurationComplete, false);
  assert.equal(result.warnings.length, 0);
  assert.ok(result.issues.some((issue) => issue.code === "multiple_generation_provider_credentials"));

  const single = readyEnvironment();
  single.OPENAI_API_KEY = "unrelated-openai-credential";
  const singleResult = assessModelAcceptanceEnvironment(single);
  assert.equal(singleResult.configurationComplete, false);
  assert.ok(singleResult.issues.some((issue) => issue.code === "unrelated_provider_credentials_present"));
});

test("run template preserves every required case as not-run and never claims formal acceptance", () => {
  const fixture = validateModelAcceptanceFixture(fixtureRoot);
  const preflight = assessModelAcceptanceEnvironment(readyEnvironment());
  const template = createModelAcceptanceRunTemplate(fixture, preflight, new Date("2026-10-01T00:00:00.000Z"));
  assert.equal(template.status, "not_run");
  assert.equal(template.formalAcceptance, false);
  assert.deepEqual(template.acceptanceBoundary, {
    configuration: "complete",
    protocol: "not_checked",
    modelQuality: "not_run",
    formalAcceptance: "not_accepted"
  });
  assert.equal(template.summary.executed, 0);
  assert.equal(template.summary.keywordFallback, null);
  assert.equal(template.summary.humanReviewed, false);
  assert.equal(template.indexSteps.length, 6);
  assert.equal(template.retrieval.length, 19);
  assert.equal(template.conversations.flatMap((item) => item.turns).length, 12);
  assert.equal(template.noEvidence.length, 3);
  assert.equal(template.sourceAccess.length, 1);
  assert.ok(template.retrieval.every((item) => item.status === "not_run"));
});

test("fixture validation and preflight are offline and cannot turn fallback or mock evidence into acceptance", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("model acceptance contract must not make network requests");
  };
  try {
    const fixture = validateModelAcceptanceFixture(fixtureRoot);
    const preflight = assessModelAcceptanceEnvironment(readyEnvironment());
    const template = createModelAcceptanceRunTemplate(fixture, preflight);
    assert.equal(fixture.acceptanceBoundary.protocol, "not_checked");
    assert.equal(fixture.acceptanceBoundary.modelQuality, "not_run");
    assert.equal(fixture.acceptanceBoundary.formalAcceptance, "not_accepted");
    assert.equal(preflight.externalCallsMade, 0);
    assert.equal(preflight.protocol.status, "not_checked");
    assert.equal(preflight.modelQuality.status, "not_run");
    assert.equal(preflight.formalAcceptance.status, "not_accepted");
    assert.equal(template.formalAcceptance, false);
    assert.equal(template.summary.keywordFallback, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("local protocol contract is repeatable without global network and never becomes semantic quality evidence", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("global network must not be used by local protocol contract");
  };
  try {
    const result = await runLocalModelAcceptanceProtocol();
    assert.equal(result.status, "protocol_pass");
    assert.equal(result.localFixture, true);
    assert.equal(result.externalCallsMade, 0);
    assert.ok(result.loopbackRequestsMade >= 3);
    assert.ok(result.localRequestsMade >= 20);
    assert.equal(result.semanticQualityValidated, false);
    assert.equal(result.formalAcceptance, false);
    assert.deepEqual(result.acceptanceBoundary, {
      configuration: "not_evaluated",
      protocol: "pass_local_fixture_only",
      modelQuality: "not_run",
      formalAcceptance: "not_accepted"
    });
    assert.equal(result.channels.researchEmbedding.dimensions, 2);
    assert.equal(result.channels.knowledgeEmbedding.dimensions, 2);
    assert.deepEqual(result.channels.generation.dialects.map((item) => item.dialect), [
      "openai_chat_completions",
      "openai_responses",
      "anthropic_messages"
    ]);
    assert.deepEqual(result.channels.generation.dialects.map((item) => item.nonStreaming.content), [
      "LOCAL_PROTOCOL_RESPONSE_OPENAI_CHAT",
      "LOCAL_PROTOCOL_RESPONSE_OPENAI_RESPONSES",
      "LOCAL_PROTOCOL_RESPONSE_ANTHROPIC"
    ]);
    assert.deepEqual(result.channels.generation.dialects.map((item) => item.streaming.text), [
      "LOCAL_PROTOCOL_STREAM_CHAT",
      "LOCAL_PROTOCOL_STREAM_RESPONSES",
      "LOCAL_PROTOCOL_STREAM_ANTHROPIC"
    ]);
    assert.deepEqual(result.channels.generation.dialects.map((item) => item.nonStreaming.usage), [
      { inputTokens: 11, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      { inputTokens: 11, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 },
      { inputTokens: 11, outputTokens: 7, reasoningTokens: 0, cacheReadTokens: 3, cacheWriteTokens: 4 }
    ]);
    assert.deepEqual(result.channels.generation.dialects.map((item) => item.streaming.usage), [
      { inputTokens: 11, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      { inputTokens: 11, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 },
      { inputTokens: 11, outputTokens: 7, reasoningTokens: 0, cacheReadTokens: 3, cacheWriteTokens: 4 }
    ]);
    assert.deepEqual(result.failureClassification.map((item) => [item.scenario, item.category]), [
      ["embedding_auth", "auth"],
      ["embedding_rate_limit", "rate_limit"],
      ["embedding_bad_response", "bad_response"],
      ["embedding_timeout", "timeout"],
      ["generation_server_error:openai_chat_completions", "server_error"],
      ["generation_bad_response:openai_chat_completions", "bad_response"],
      ["generation_stream_error:openai_chat_completions", "bad_response"],
      ["generation_missing_usage:openai_chat_completions", "bad_response"],
      ["generation_server_error:openai_responses", "server_error"],
      ["generation_bad_response:openai_responses", "bad_response"],
      ["generation_stream_error:openai_responses", "bad_response"],
      ["generation_missing_usage:openai_responses", "bad_response"],
      ["generation_server_error:anthropic_messages", "server_error"],
      ["generation_bad_response:anthropic_messages", "bad_response"],
      ["generation_stream_error:anthropic_messages", "bad_response"],
      ["generation_missing_usage:anthropic_messages", "bad_response"],
      ["generation_first_token_timeout", "timeout"],
      ["generation_total_timeout", "timeout"],
      ["generation_abort_signal", "timeout"]
    ]);
    assert.match(result.warnings.join("\n"), /不证明真实模型/);
    assert.match(result.warnings.join("\n"), /keyword_fallback/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model acceptance failure classification keeps timeout and network distinct", () => {
  assert.deepEqual(classifyModelAcceptanceFailure(new DOMException("aborted", "AbortError")), {
    category: "timeout",
    retryable: true
  });
  assert.deepEqual(classifyModelAcceptanceFailure(new TypeError("fetch failed")), {
    category: "network",
    retryable: true
  });
});
