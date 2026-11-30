import { registeredModel, type ModelOption } from "./model-registry.js";

export const RESEARCH_IMAGE_MODEL_IDS = ["paddleocr-vl-1.5", "deepseek-ocr"] as const;
export type ResearchImageModelId = (typeof RESEARCH_IMAGE_MODEL_IDS)[number];

const DEFAULT_RESEARCH_IMAGE_MODEL_ID: ResearchImageModelId = "paddleocr-vl-1.5";
const IMAGE_PROVIDER_ALIAS_BY_KEY_SLOT = new Map<string, string>([
  ["SILICONFLOW_API_KEY", "siliconflow"]
]);

export class ResearchImageModelRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchImageModelRegistryError";
  }
}

export interface CanonicalResearchImageModel {
  modelId: ResearchImageModelId;
  modelAlias: ResearchImageModelId;
  modelVersion: string;
  providerAlias: string;
  registry: Readonly<ModelOption>;
}

function explicitValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  if (!(name in environment)) return undefined;
  const value = environment[name]?.trim();
  if (!value) throw new ResearchImageModelRegistryError(`${name} 配置为空`);
  return value;
}

/**
 * Resolve the one canonical image-model identity used by disclosure, persistence and provider I/O.
 * Compatibility environment variables may repeat the canonical provider/model for deployment
 * assertions, but they are never allowed to override the registry.
 */
export function resolveCanonicalResearchImageModel(
  environment: NodeJS.ProcessEnv = process.env
): CanonicalResearchImageModel {
  const configuredId = explicitValue(environment, "RESEARCH_IMAGE_MODEL_ID") ?? DEFAULT_RESEARCH_IMAGE_MODEL_ID;
  if (!(RESEARCH_IMAGE_MODEL_IDS as readonly string[]).includes(configuredId)) {
    throw new ResearchImageModelRegistryError("研究图片模型不在固定视觉模型列表中");
  }
  const modelId = configuredId as ResearchImageModelId;
  const registry = registeredModel(modelId);
  if (!registry || registry.id !== modelId || !registry.model.trim() || !registry.baseUrl.trim()) {
    throw new ResearchImageModelRegistryError("研究图片模型 registry 条目缺失或不完整");
  }
  const providerAlias = IMAGE_PROVIDER_ALIAS_BY_KEY_SLOT.get(registry.apiKeyEnv);
  if (!providerAlias) {
    throw new ResearchImageModelRegistryError("研究图片模型 registry 密钥槽未获授权");
  }
  const configuredProvider = explicitValue(environment, "RESEARCH_IMAGE_PROVIDER_ALIAS");
  if (configuredProvider !== undefined && configuredProvider !== providerAlias) {
    throw new ResearchImageModelRegistryError("研究图片供应商别名与 registry 不匹配");
  }
  const configuredVersion = explicitValue(environment, "RESEARCH_IMAGE_MODEL_VERSION");
  if (configuredVersion !== undefined && configuredVersion !== registry.model) {
    throw new ResearchImageModelRegistryError("研究图片模型版本与 registry 不匹配");
  }
  return Object.freeze({
    modelId,
    modelAlias: modelId,
    modelVersion: registry.model,
    providerAlias,
    registry
  });
}
