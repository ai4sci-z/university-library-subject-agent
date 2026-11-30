import { createServer } from "node:http";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { knowledgeChunks, knowledgeDocuments } from "../src/db/schema.js";
import { chatCompletion, embedTexts, isEmbeddingConfigured, isLLMConfigured, retrieveKnowledge } from "../src/lib/llm.js";
import { isWebSearchConfigured, searchWeb } from "../src/lib/websearch.js";

// 验证 AI 接入层本身：知识库召回 + OpenAI 兼容调用协议。
// 使用本地模拟模型服务，不需要真实密钥；甲方密钥就位后同一条代码路径直接生效。

const passed: string[] = [];
function step(label: string) {
  passed.push(label);
  console.log(`✓ ${label}`);
}

async function main() {
  const marker = `llm-${Date.now()}`;

  // 1. 未配置密钥时明确报告未就绪
  delete process.env.LLM_API_KEY;
  if (await isLLMConfigured()) throw new Error("没有密钥时不应报告 LLM 已配置");
  step("无密钥时正确报告未配置");

  // 2. 知识库召回：灌入一篇就绪文档后按关键词命中
  const [docResult] = await db.insert(knowledgeDocuments).values({
    title: `数字人文研究方法指南 ${marker}`,
    subject: "文学",
    sourceType: "manual",
    ingestStatus: "ready"
  });
  const documentId = Number(docResult.insertId);
  await db.insert(knowledgeChunks).values([
    { documentId, chunkIndex: 0, content: "数字人文研究常用文本挖掘、社会网络分析与地理信息可视化方法。" },
    { documentId, chunkIndex: 1, content: "语料库建设是数字人文项目的基础环节，需要规范的元数据。" }
  ]);
  const hits = await retrieveKnowledge("数字人文有哪些研究方法？", "文学", 8);
  if (!hits.some((hit) => hit.documentId === documentId && hit.content.includes("文本挖掘"))) {
    throw new Error("知识库关键词召回没有命中已就绪文档");
  }
  step("知识库文档灌入后立即可被召回");

  // 3. OpenAI 兼容协议调用：本地模拟服务验证请求头、请求体与响应解析
  let receivedAuth = "";
  let receivedModel = "";
  // 简易确定性“嵌入”：按主题词方向生成向量，保证相关内容余弦相似度更高
  const topicVector = (text: string) => [Number(text.includes("数字人文")), Number(text.includes("量子")), Number(text.includes("农业")), 0.01];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; });
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/search")) {
        const query = new URL(request.url, "http://localhost").searchParams.get("q") ?? "";
        response.end(JSON.stringify({ results: [{ title: `搜索结果：${query}`, url: "https://example.edu/qi", content: "网络检索到的摘要内容。" }] }));
        return;
      }
      receivedAuth = request.headers.authorization ?? "";
      const parsed = JSON.parse(body) as { model: string; input?: string[] | string };
      receivedModel = parsed.model;
      if (request.url?.includes("/embeddings")) {
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input ?? ""];
        response.end(JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: topicVector(text) })) }));
        return;
      }
      response.end(JSON.stringify({ model: receivedModel, choices: [{ message: { content: `模拟回答 ${marker}` } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("模拟模型服务启动失败");
  process.env.LLM_API_KEY = "test-key";
  process.env.LLM_BASE_URL = `http://127.0.0.1:${address.port}`;

  if (!(await isLLMConfigured())) throw new Error("配置密钥与端点后应报告 LLM 已配置");
  const { content } = await chatCompletion([
    { role: "system", content: "你是测试助手" },
    { role: "user", content: "协议验证" }
  ]);
  if (content !== `模拟回答 ${marker}`) throw new Error("模型响应内容解析不正确");
  if (receivedAuth !== "Bearer test-key") throw new Error("密钥没有以 Bearer 头发送");
  if (!receivedModel) throw new Error("请求体缺少模型名");
  step("OpenAI 兼容协议请求与响应解析正确");

  // 4. 向量检索：配置嵌入模型后，语义相关分块应排在首位
  process.env.LLM_EMBED_MODEL = "mock-embed";
  if (!(await isEmbeddingConfigured())) throw new Error("配置嵌入模型后应报告嵌入已启用");
  const [probe] = await embedTexts(["数字人文 探针"]);
  if (probe[0] !== 1) throw new Error("嵌入协议解析不正确");
  const chunkRows = await db.select({ id: knowledgeChunks.id, content: knowledgeChunks.content }).from(knowledgeChunks).where(eq(knowledgeChunks.documentId, documentId));
  for (const row of chunkRows) {
    await db.update(knowledgeChunks).set({ embedding: topicVector(row.content), embeddingModel: "mock-embed" }).where(eq(knowledgeChunks.id, row.id));
  }
  const vectorHits = await retrieveKnowledge("数字人文有哪些研究方法？", "文学", 8);
  if (!vectorHits.length || !vectorHits[0].content.includes("数字人文")) {
    throw new Error("向量检索没有召回语义相关分块");
  }
  delete process.env.LLM_EMBED_MODEL;
  step("向量余弦检索按语义相关度召回");

  // 5. 联网搜索适配层：SearXNG 兼容 JSON 协议解析
  delete process.env.WEB_SEARCH_ENDPOINT;
  if (isWebSearchConfigured()) throw new Error("未配置检索端点时不应报告联网搜索已启用");
  process.env.WEB_SEARCH_ENDPOINT = `http://127.0.0.1:${address.port}`;
  if (!isWebSearchConfigured()) throw new Error("配置检索端点后应报告联网搜索已启用");
  const webResults = await searchWeb("量子信息", 3);
  if (!webResults.length || !webResults[0].title.includes("量子信息") || webResults[0].url !== "https://example.edu/qi") {
    throw new Error("联网搜索结果解析不正确");
  }
  delete process.env.WEB_SEARCH_ENDPOINT;
  step("联网搜索适配层协议解析正确");

  // 4. 清理测试数据
  await db.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, documentId));
  await db.delete(knowledgeDocuments).where(eq(knowledgeDocuments.id, documentId));
  server.close();
  step("测试知识库数据已清理");

  console.log(JSON.stringify({ ok: true, marker, checks: passed.length }, null, 2));
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
