import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { knowledgeChunks, knowledgeDocuments } from "../src/db/schema.js";
import { embedKnowledgeTexts, loadLLMConfig, resolveKnowledgeEmbeddingConfig } from "../src/lib/llm.js";
import { isVectorDbConfigured, upsertVectors } from "../src/lib/vector-store.js";

// 知识库秒级导入工具：
//   npm run kb:import -- <目录>
// 目录中每个 .md/.txt 文件即一份文档；Markdown 可带 frontmatter（title/subject/source/license）。
// 自动分块入库并置为 ready；配置了嵌入服务（LLM_API_KEY + LLM_EMBED_MODEL/管理端配置）时同步写入向量。
// 同名文档（title 相同）会被替换，因此可重复导入、即导即生效。

const CHUNK_SIZE = 700;

interface ParsedDocument {
  title: string;
  subject?: string;
  sourceUrl?: string;
  license?: string;
  body: string;
}

function parseDocument(path: string): ParsedDocument {
  const raw = readFileSync(path, "utf-8");
  const fallbackTitle = basename(path).replace(/\.(md|txt)$/i, "");
  const front = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  const meta: Record<string, string> = {};
  let body = raw;
  if (front) {
    body = raw.slice(front[0].length);
    for (const line of front[1].split("\n")) {
      const [key, ...rest] = line.split(":");
      if (key && rest.length) meta[key.trim()] = rest.join(":").trim();
    }
  }
  return {
    title: meta.title || fallbackTitle,
    subject: meta.subject,
    sourceUrl: meta.source,
    license: meta.license,
    body: body.trim()
  };
}

function chunkBody(body: string): string[] {
  const paragraphs = body.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length > CHUNK_SIZE) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = current ? `${current}\n${paragraph}` : paragraph;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function main() {
  const directory = resolve(process.argv[2] ?? "samples/knowledge");
  const files = readdirSync(directory).filter((name) => /\.(md|txt)$/i.test(name));
  if (files.length === 0) {
    console.error(`目录 ${directory} 中没有 .md/.txt 文档`);
    process.exit(1);
  }
  const llmConfig = await loadLLMConfig();
  const embeddingConfig = resolveKnowledgeEmbeddingConfig(llmConfig);
  const embeddable = Boolean(embeddingConfig);
  console.log(`导入目录：${directory}（${files.length} 份文档，向量：${embeddable ? "启用" : "未配置，使用关键词召回"}）`);

  let totalChunks = 0;
  for (const file of files) {
    const doc = parseDocument(join(directory, file));
    const chunks = chunkBody(doc.body);
    // 同名文档替换，保证可重复导入
    const existing = await db.select({ id: knowledgeDocuments.id }).from(knowledgeDocuments).where(eq(knowledgeDocuments.title, doc.title));
    for (const row of existing) {
      await db.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, row.id));
      await db.delete(knowledgeDocuments).where(eq(knowledgeDocuments.id, row.id));
    }
    const [inserted] = await db.insert(knowledgeDocuments).values({
      title: doc.title,
      subject: doc.subject,
      sourceType: "manual",
      sourceUrl: doc.sourceUrl,
      license: doc.license,
      ingestStatus: "processing"
    });
    const documentId = Number(inserted.insertId);
    const vectors = embeddable ? await embedKnowledgeTexts(chunks, llmConfig) : [];
    await db.insert(knowledgeChunks).values(chunks.map((content, index) => ({
      documentId,
      chunkIndex: index,
      content,
      embedding: vectors[index],
      embeddingModel: vectors[index] ? embeddingConfig?.model : undefined,
      tokenCount: Math.round(content.length / 2)
    })));
    // 配置了专业向量库时同步写入，检索即刻走向量库（未配置则仅存 MySQL）
    if (vectors.length && isVectorDbConfigured()) {
      const stored = await db.select({ id: knowledgeChunks.id, chunkIndex: knowledgeChunks.chunkIndex })
        .from(knowledgeChunks).where(eq(knowledgeChunks.documentId, documentId));
      await upsertVectors(stored
        .filter((row) => vectors[row.chunkIndex])
        .map((row) => ({ chunkId: row.id, documentId, subject: doc.subject ?? null, vector: vectors[row.chunkIndex] })));
    }
    await db.update(knowledgeDocuments).set({ ingestStatus: "ready" }).where(eq(knowledgeDocuments.id, documentId));
    totalChunks += chunks.length;
    console.log(`✓ ${doc.title}（${doc.subject ?? "未标学科"}，${chunks.length} 块${vectors.length ? "，已嵌入" : ""}）`);
  }
  console.log(JSON.stringify({ ok: true, documents: files.length, chunks: totalChunks }));
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
