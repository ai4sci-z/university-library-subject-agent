export type SpecializedCapability = "image_generation" | "speech_recognition" | "embedding" | "reranking";

export interface SpecializedModelOption {
  model: string;
  label: string;
  capability: SpecializedCapability;
  apiPath: string;
  status: "registered_pending_adapter";
}

/**
 * 负责人确认的硅基流动免费专用模型目录。
 * 它们使用的不是 chat/completions 协议；先登记为资产，等任务队列进入对应能力阶段再开放 UI。
 */
export const SPECIALIZED_MODELS: readonly SpecializedModelOption[] = [
  { model: "Kwai-Kolors/Kolors", label: "Kolors", capability: "image_generation", apiPath: "/images/generations", status: "registered_pending_adapter" },
  { model: "TeleAI/TeleSpeechASR", label: "TeleSpeechASR", capability: "speech_recognition", apiPath: "/audio/transcriptions", status: "registered_pending_adapter" },
  { model: "FunAudioLLM/SenseVoiceSmall", label: "SenseVoiceSmall", capability: "speech_recognition", apiPath: "/audio/transcriptions", status: "registered_pending_adapter" },
  { model: "BAAI/bge-m3", label: "BGE-M3", capability: "embedding", apiPath: "/embeddings", status: "registered_pending_adapter" },
  { model: "BAAI/bge-large-zh-v1.5", label: "BGE Large 中文", capability: "embedding", apiPath: "/embeddings", status: "registered_pending_adapter" },
  { model: "BAAI/bge-large-en-v1.5", label: "BGE Large English", capability: "embedding", apiPath: "/embeddings", status: "registered_pending_adapter" },
  { model: "BAAI/bge-reranker-v2-m3", label: "BGE Reranker v2 M3", capability: "reranking", apiPath: "/rerank", status: "registered_pending_adapter" }
] as const;

export function publicSpecializedModelList() {
  return SPECIALIZED_MODELS.map((item) => ({
    id: `planned:${item.model}`,
    label: item.label,
    hint: "暂不可用 · 等待专用能力适配",
    group: item.capability === "image_generation" ? "图像生成"
      : item.capability === "speech_recognition" ? "语音识别"
        : item.capability === "embedding" ? "向量模型" : "重排模型",
    available: false as const
  }));
}
