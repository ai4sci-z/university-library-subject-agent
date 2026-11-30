import { existsSync } from "node:fs";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, siteSettings } from "../db/schema.js";
import { adminProcedure, router } from "../trpc.js";
import { chatCompletion, isLLMConfigured } from "../lib/llm.js";
import { buildAuditRecord } from "../lib/audit.js";

const llmConfigInput = z.object({
  provider: z.string().min(1),
  modelName: z.string().min(1),
  endpoint: z.string().trim().optional(),
  recallLimit: z.number().int().min(1).max(50),
  citationStrategy: z.enum(["required", "on-demand"]),
  safetyEnabled: z.boolean(),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().int().min(128).max(32768)
});

const defaultLLMConfig = {
  provider: "OpenAI 兼容接口",
  modelName: "academic-assistant",
  endpoint: "",
  recallLimit: 8,
  citationStrategy: "required" as const,
  safetyEnabled: true,
  temperature: 0.3,
  maxTokens: 4096
};

export const settingsRouter = router({
  getLLM: adminProcedure.query(async () => {
    const [row] = await db
      .select({ value: siteSettings.settingValue, updatedAt: siteSettings.updatedAt })
      .from(siteSettings)
      .where(eq(siteSettings.settingKey, "llm.config"))
      .limit(1);
    return {
      config: row ? llmConfigInput.parse(row.value) : defaultLLMConfig,
      updatedAt: row?.updatedAt ?? null,
      // 运行时封顶值（见 lib/llm.ts 的 loadLLMConfig）：表单里存再大的 maxTokens，
      // 实际调用时也会被压到这个值。返回给前端展示，避免管理员误以为改了就生效。
      maxTokensCeiling: Number(process.env.LLM_MAX_OUTPUT_TOKENS) || 2048
    };
  }),
  updateLLM: adminProcedure.input(llmConfigInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [previous] = await tx.select({ value: siteSettings.settingValue }).from(siteSettings)
        .where(eq(siteSettings.settingKey, "llm.config")).for("update").limit(1);
      await tx
        .insert(siteSettings)
        .values({
          settingKey: "llm.config",
          settingValue: input,
          description: "学科智能体模型服务、知识库检索、引用与安全策略"
        })
        .onDuplicateKeyUpdate({
          set: {
            settingValue: input,
            description: "学科智能体模型服务、知识库检索、引用与安全策略",
            // 显式写 updatedAt：MySQL 的 ON UPDATE 在「保存了完全相同的值」时不会触发，
            // 而前端要靠这个时间戳区分「用过保存」还是「默认配置」，所以每次保存都强制刷新。
            updatedAt: new Date()
          }
        });
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "llm.config.update", targetType: "site_setting", targetId: "llm.config",
        before: previous?.value ?? defaultLLMConfig, after: input
      }));
      return { ok: true, config: input };
    });
  }),
  // 可选入参：传了就用表单当前值做连通性测试（管理员改完还没保存也能先验证），
  // 不传则退回库里已保存的配置，保持旧行为。
  testLLM: adminProcedure.input(llmConfigInput.optional()).mutation(async ({ input }) => {
    if (!process.env.LLM_API_KEY) {
      return { ok: false as const, message: "尚未配置 LLM_API_KEY / 端点，无法连通。" };
    }
    const startedAt = Date.now();
    try {
      if (input) {
        // 带入参时不能走 lib/llm.ts 的 chatCompletion（它只读库里配置）。
        // 端点解析规则与 loadLLMConfig 保持一致：表单值优先，其次环境变量；
        // 主机上跑时把容器内地址改写回本机，避免测试结果与真实运行不一致。
        let endpoint = (input.endpoint?.trim() || process.env.LLM_BASE_URL?.trim() || "").replace(/\/+$/, "");
        if (endpoint && !existsSync("/.dockerenv") && endpoint.includes("host.docker.internal")) {
          endpoint = endpoint.replace("host.docker.internal", "127.0.0.1");
        }
        if (!endpoint) {
          return { ok: false as const, message: "尚未配置 LLM_API_KEY / 端点，无法连通。" };
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30_000);
        try {
          const response = await fetch(`${endpoint}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LLM_API_KEY}` },
            body: JSON.stringify({
              model: input.modelName,
              messages: [
                { role: "system", content: "你是连通性测试助手，请只回复：连接正常" },
                { role: "user", content: "连通性测试" }
              ],
              temperature: input.temperature,
              // 连通性测试只要几个字，固定小额度即可，避免误传大值拖慢测试
              max_tokens: 64
            }),
            signal: controller.signal
          });
          if (!response.ok) {
            const detail = await response.text().catch(() => "");
            return { ok: false as const, message: `模型服务返回 ${response.status}：${detail.slice(0, 200)}` };
          }
          const payload = await response.json() as { choices?: { message?: { content?: string } }[]; model?: string };
          const content = payload.choices?.[0]?.message?.content;
          if (!content) return { ok: false as const, message: "模型服务没有返回内容" };
          return { ok: true as const, model: payload.model ?? input.modelName, latencyMs: Date.now() - startedAt, sample: content.slice(0, 60) };
        } finally {
          clearTimeout(timeout);
        }
      }
      if (!(await isLLMConfigured())) {
        return { ok: false as const, message: "尚未配置 LLM_API_KEY / 端点，无法连通。" };
      }
      const { content, model } = await chatCompletion([
        { role: "system", content: "你是连通性测试助手，请只回复：连接正常" },
        { role: "user", content: "连通性测试" }
      ]);
      return { ok: true as const, model, latencyMs: Date.now() - startedAt, sample: content.slice(0, 60) };
    } catch (error) {
      return { ok: false as const, message: error instanceof Error ? error.message : "未知错误" };
    }
  })
});
