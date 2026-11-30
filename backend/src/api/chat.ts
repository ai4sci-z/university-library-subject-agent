import { and, asc, desc, eq, notLike } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { chatMessages } from "../db/schema.js";
import { authedProcedure, publicProcedure, router } from "../trpc.js";
import { loadLLMConfig } from "../lib/llm.js";
import { automaticModel, defaultModel, publicModelList } from "../lib/model-registry.js";
import { publicSpecializedModelList } from "../lib/specialized-model-registry.js";
import { publicChatCitations, resolveChatSource } from "../lib/chat-sources.js";
import { isConsultationSessionNamespace } from "../lib/consultation-session-id.js";
import { sourceIdInput } from "../lib/source-contract.js";

export const chatHistoryInput = z.object({
  sessionId: z.string().min(1).refine(
    (value) => !isConsultationSessionNamespace(value),
    { message: "专家咨询会话不能作为普通问答会话访问" }
  )
}).optional();

// 问答只保留 SSE 流式一条路径（POST /api/chat/stream，见 chat-stream.ts）。
// 曾经有过非流式的 chat.ask，2026-08 删除：它已被 SSE 取代却仍对外开放，
// 存在「先出答案后查工具导致引用错位」和变量声明顺序的运行时缺陷，
// 且缺少 SSE 路径的防注入围栏——留着只会成为无人维护的第二条真相。
export const chatRouter = router({
  // 可选模型列表。只返回 id、显示名与说明，不含接口地址与密钥。
  models: publicProcedure.query(async () => {
    const config = await loadLLMConfig();
    const selectedDefault = automaticModel(config.defaultModelId) ?? defaultModel();
    return {
      models: publicModelList().map((model) => ({ ...model, available: true as const })),
      plannedModels: publicSpecializedModelList(),
      defaultModelId: selectedDefault?.id ?? null
    };
  }),

  history: authedProcedure.input(chatHistoryInput).query(async ({ input, ctx }) => ({
    userId: ctx.user.id,
    items: (await db
      .select()
      .from(chatMessages)
      .where(and(
        eq(chatMessages.userId, ctx.user.id),
        // 咨询消息属于独立业务域，不能依赖前端过滤后再返回给普通问答历史。
        notLike(chatMessages.sessionId, "expert-%"),
        ...(input?.sessionId ? [eq(chatMessages.sessionId, input.sessionId)] : [])
      ))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id)))
      .map((message) => ({ ...message, citations: publicChatCitations(message.citations) }))
  })),
  source: authedProcedure.input(sourceIdInput).query(({ input, ctx }) => resolveChatSource(ctx.user.id, input.sourceId))
});
