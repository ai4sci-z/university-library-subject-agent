import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import {
  assessModelAcceptanceEnvironment,
  createModelAcceptanceRunTemplate,
  modelAcceptanceKnowledgeConfigFingerprint,
  readModelAcceptanceCandidateGitState,
  runLocalModelAcceptanceProtocol,
  validateModelAcceptanceFixture
} from "../src/lib/model-acceptance-contract.js";

const moduleRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const root = existsSync(resolve(moduleRoot, "qa/fixtures/0915-model-acceptance"))
  ? moduleRoot
  : existsSync(resolve(moduleRoot, "../qa/fixtures/0915-model-acceptance"))
    ? resolve(moduleRoot, "..")
    : resolve(moduleRoot, "../..");
const fixtureRoot = resolve(root, "qa/fixtures/0915-model-acceptance");
const command = process.argv[2] ?? "validate";

try {
  const fixture = validateModelAcceptanceFixture(fixtureRoot);
  if (command === "validate") {
    process.stdout.write(`${JSON.stringify(fixture, null, 2)}\n`);
  } else if (command === "preflight") {
    const preflight = assessModelAcceptanceEnvironment(process.env, {
      candidateGit: readModelAcceptanceCandidateGitState(root)
    });
    process.stdout.write(`${JSON.stringify({ fixture, preflight }, null, 2)}\n`);
    if (!preflight.ok) process.exitCode = 2;
  } else if (command === "template") {
    const preflight = assessModelAcceptanceEnvironment(process.env, {
      candidateGit: readModelAcceptanceCandidateGitState(root)
    });
    process.stdout.write(`${JSON.stringify(createModelAcceptanceRunTemplate(fixture, preflight), null, 2)}\n`);
    if (!preflight.ok) process.exitCode = 2;
  } else if (command === "protocol") {
    const protocol = await runLocalModelAcceptanceProtocol();
    const generationDialects = protocol.channels.generation.dialects.map((item) => item.dialect).sort();
    const expectedDialects = ["anthropic_messages", "openai_chat_completions", "openai_responses"];
    if (protocol.externalCallsMade !== 0
      || protocol.semanticQualityValidated
      || protocol.formalAcceptance
      || JSON.stringify(generationDialects) !== JSON.stringify(expectedDialects)) {
      throw new Error("离线协议门禁失败：必须覆盖三种生成协议、零外部调用，且不得宣称语义质量或正式验收通过");
    }
    process.stdout.write(`${JSON.stringify({ fixture, protocol }, null, 2)}\n`);
  } else if (command === "runtime-config") {
    const [{ loadLLMConfig }, { pool }] = await Promise.all([
      import("../src/lib/llm.js"),
      import("../src/db/client.js")
    ]);
    try {
      const config = await loadLLMConfig();
      const modelVersion = process.env.LLM_EMBED_MODEL_VERSION?.trim() || null;
      const endpoint = config.endpoint?.trim().replace(/\/+$/, "") || null;
      const model = config.embeddingModel?.trim() || process.env.LLM_EMBED_MODEL?.trim() || null;
      const fingerprint = modelAcceptanceKnowledgeConfigFingerprint({ endpoint, model, modelVersion });
      let host = null;
      let pathname = null;
      if (endpoint) {
        const parsed = new URL(endpoint);
        host = parsed.host;
        pathname = parsed.pathname;
      }
      process.stdout.write(`${JSON.stringify({
        source: "site_settings.llm.config",
        host,
        pathname,
        model,
        modelVersion,
        fingerprint,
        note: "只输出脱敏运行时配置指纹；不会发起模型请求或输出密钥"
      }, null, 2)}\n`);
    } finally {
      await pool.end();
    }
  } else {
    throw new Error("只支持 validate、preflight、template、protocol 或 runtime-config");
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({ ok: false, category: "model_acceptance_contract", message: error instanceof Error ? error.message : "unknown" })}\n`);
  process.exitCode = 1;
}
