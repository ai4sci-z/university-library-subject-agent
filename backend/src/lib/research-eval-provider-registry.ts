import {
  assertModelAllowed,
  registeredModel,
  resolveApiKey,
  type ModelOption
} from "./model-registry.js";

export const RESEARCH_EVAL_PROVIDER_CAPABILITY_CONTRACT_VERSION =
  "research-eval-provider-capability.v1";

export type ResearchEvalProviderAlias =
  | "deepseek_official"
  | "siliconflow"
  | "zhipu"
  | "customer_openai";

export interface ResearchEvalProviderAvailability {
  modelAlias: string;
  providerAlias: ResearchEvalProviderAlias | null;
  registered: boolean;
  allowlisted: boolean;
  keyConfigured: boolean;
  providerIdempotency: "unverified";
  externalDispatchReady: false;
  reason: "model_unregistered" | "provider_unrecognized" | "model_not_allowed"
    | "key_missing" | "provider_idempotency_unverified";
}

type ProviderCapabilityIdentity = {
  providerAlias: string;
  modelVersion: string;
};

declare const providerCapabilityBrand: unique symbol;

/**
 * Opaque, process-local evidence that a server-owned provider contract was checked.
 * The WeakSet below is the runtime authority; constructing a look-alike object does
 * not grant permission to cross the network boundary.
 */
export type ResearchEvalProviderDispatchCapability = Readonly<{
  contractVersion: typeof RESEARCH_EVAL_PROVIDER_CAPABILITY_CONTRACT_VERSION;
  providerAlias: string;
  modelVersion: string;
  [providerCapabilityBrand]: true;
}>;

const issuedCapabilities = new WeakSet<object>();

function stableProviderAlias(option: ModelOption): ResearchEvalProviderAlias | null {
  if (option.apiKeyEnv === "DEEPSEEK_API_KEY") return "deepseek_official";
  if (option.apiKeyEnv === "SILICONFLOW_API_KEY") return "siliconflow";
  if (option.apiKeyEnv === "LLM_API_KEY") return "zhipu";
  if (option.apiKeyEnv === "CUSTOM_LLM_API_KEY") return "customer_openai";
  return null;
}

/**
 * Safe server-side inspection of the existing model registry. No endpoint, key,
 * key-slot name, price, prompt or user identifier is returned.
 *
 * As of 2026-08-22, the official DeepSeek Chat Completions contract documents a
 * response id and usage, but not a client idempotency key with exactly-once
 * semantics. The other configured providers likewise have no reviewed contract in
 * this repository, so every real provider remains fail-closed until explicit
 * evidence and compatibility tests are added here.
 */
export function inspectResearchEvalProviderAvailability(
  modelAlias: string
): ResearchEvalProviderAvailability {
  const option = registeredModel(modelAlias);
  if (!option) {
    return {
      modelAlias,
      providerAlias: null,
      registered: false,
      allowlisted: false,
      keyConfigured: false,
      providerIdempotency: "unverified",
      externalDispatchReady: false,
      reason: "model_unregistered"
    };
  }
  const providerAlias = stableProviderAlias(option);
  if (!providerAlias) {
    return {
      modelAlias,
      providerAlias: null,
      registered: true,
      allowlisted: false,
      keyConfigured: false,
      providerIdempotency: "unverified",
      externalDispatchReady: false,
      reason: "provider_unrecognized"
    };
  }
  try {
    assertModelAllowed(option);
  } catch {
    return {
      modelAlias,
      providerAlias,
      registered: true,
      allowlisted: false,
      keyConfigured: Boolean(resolveApiKey(option)),
      providerIdempotency: "unverified",
      externalDispatchReady: false,
      reason: "model_not_allowed"
    };
  }
  const keyConfigured = Boolean(resolveApiKey(option));
  return {
    modelAlias,
    providerAlias,
    registered: true,
    allowlisted: true,
    keyConfigured,
    providerIdempotency: "unverified",
    externalDispatchReady: false,
    reason: keyConfigured ? "provider_idempotency_unverified" : "key_missing"
  };
}

export function requireResearchEvalProviderDispatchCapability(
  modelAlias: string
): ResearchEvalProviderDispatchCapability {
  const availability = inspectResearchEvalProviderAvailability(modelAlias);
  throw new Error(
    availability.reason === "provider_idempotency_unverified"
      ? "评测 provider 尚无经核验的服务端幂等契约，已阻止外发"
      : "评测 provider 未满足注册表、允许列表或密钥契约，已阻止外发"
  );
}

/**
 * Deterministic no-network capability used only by the isolated dispatch ledger
 * regression. It cannot authorize an arbitrary alias/model and is unavailable in
 * development, staging or production.
 */
export function createResearchEvalProviderDispatchCapabilityTestAdapter():
ResearchEvalProviderDispatchCapability {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("评测 provider 测试能力仅允许 NODE_ENV=test");
  }
  const capability = Object.freeze({
    contractVersion: RESEARCH_EVAL_PROVIDER_CAPABILITY_CONTRACT_VERSION,
    providerAlias: "provider-canary-no-network",
    modelVersion: "candidate-2026-08"
  }) as ResearchEvalProviderDispatchCapability;
  issuedCapabilities.add(capability);
  return capability;
}

export function assertResearchEvalProviderDispatchCapability(
  capability: ResearchEvalProviderDispatchCapability,
  identity: ProviderCapabilityIdentity
): void {
  if (!capability || !issuedCapabilities.has(capability)
    || capability.contractVersion !== RESEARCH_EVAL_PROVIDER_CAPABILITY_CONTRACT_VERSION
    || capability.providerAlias !== identity.providerAlias
    || capability.modelVersion !== identity.modelVersion) {
    throw new Error("评测外发缺少服务端签发的 provider 幂等能力");
  }
}
