import { randomBytes, randomUUID, scryptSync } from "node:crypto";

export function sourceDatabaseEnabled() {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return (process.env.RUN_SOURCE_DB_ACCEPTANCE === "1" || process.env.REQUIRE_MYSQL_INTEGRATION === "1") && url.protocol === "mysql:"
      && url.hostname === "127.0.0.1" && url.port === "3307" && url.pathname === "/subject_agent_test"
      && url.username === "subject_agent" && !url.search && !url.hash;
  } catch { return false; }
}

/** Exclusive 3307 window only. No model or public network calls; all records are owned by this fixture. */
export async function createSourceAcceptanceFixture() {
  if (!sourceDatabaseEnabled()) throw new Error("Sources acceptance requires explicit isolated 3307 scheduling");
  const { db, pool } = await import("../../src/db/client.js");
  const schema = await import("../../src/db/schema.js");
  const { and, eq, inArray, sql } = await import("drizzle-orm");
  const { knowledgeCitation, sourceId } = await import("../../src/lib/source-contract.js");
  const { sealCitations } = await import("../../src/lib/chat-sources.js");
  const { invalidateGraphVersionCache } = await import("../../src/lib/graph-build.js");
  const marker = `sources-${randomUUID()}`;
  const accountIds: number[] = [];
  const [prior] = await db.select({ id: schema.graphBuilds.id }).from(schema.graphBuilds).where(eq(schema.graphBuilds.status, "active")).limit(1);
  const [max] = await db.select({ version: sql<number>`max(${schema.graphBuilds.version})` }).from(schema.graphBuilds);
  const version = Number(max?.version ?? 0) + 1;
  let documentId = 0, resourceId = 0, expertId = 0, catalogId = 0;
  const cleanup = async () => {
    try {
      await db.delete(schema.graphEdges).where(eq(schema.graphEdges.graphVersion, version));
      await db.delete(schema.graphNodes).where(eq(schema.graphNodes.graphVersion, version));
      await db.delete(schema.graphCommunities).where(eq(schema.graphCommunities.graphVersion, version));
      await db.delete(schema.graphBuilds).where(eq(schema.graphBuilds.version, version));
      if (prior) await db.update(schema.graphBuilds).set({ status: "active" }).where(eq(schema.graphBuilds.id, prior.id));
      if (accountIds.length) {
        // Detail visits write browse records; a failed login can also issue a step-up token.
        for (const table of [schema.browseRecords, schema.llmCallLogs, schema.llmDailyQuota, schema.chatMessages,
          schema.authVerificationTokens, schema.authSecurityEvents, schema.localUsers]) {
          await db.delete(table).where(inArray(table.userId, accountIds));
        }
        await db.delete(schema.users).where(inArray(schema.users.id, accountIds));
      }
      await db.delete(schema.knowledgeChunks).where(eq(schema.knowledgeChunks.documentId, documentId));
      await db.delete(schema.knowledgeDocuments).where(eq(schema.knowledgeDocuments.id, documentId));
      await db.delete(schema.resources).where(eq(schema.resources.id, resourceId));
      await db.delete(schema.experts).where(eq(schema.experts.id, expertId));
      await db.delete(schema.subjectDatabases).where(eq(schema.subjectDatabases.id, catalogId));
    } finally {
      invalidateGraphVersionCache();
      await pool.end();
    }
  };
  try {
    const accounts: { id: number; username: string; password: string; role: "user" | "expert" | "admin" }[] = [];
    for (const role of ["user", "user", "expert", "admin"] as const) {
      const username = `${marker}-${accounts.length}`, password = randomBytes(24).toString("base64url"), salt = randomBytes(16).toString("hex");
      const [inserted] = await db.insert(schema.users).values({ name: "来源验收", role, email: `${username}@example.invalid` });
      const id = Number(inserted.insertId);
      accountIds.push(id);
      await db.insert(schema.localUsers).values({ userId: id, username, displayName: "来源验收", role, email: `${username}@example.invalid`, passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}`, status: "active", emailVerifiedAt: new Date(), sessionVersion: 1 });
      accounts.push({ id, username, password, role });
    }
    const title = `自制来源协议夹具 ${marker}`;
    const content = "此段为自制本地协议验收语料，仅验证来源对应与权限，不证明模型回答质量。";
    const [document] = await db.insert(schema.knowledgeDocuments).values({ title, subject: "哲学", ingestStatus: "ready", sourceType: "manual", sourceUrl: "http://127.0.0.1/private-must-not-escape" });
    documentId = Number(document.insertId);
    await db.insert(schema.knowledgeChunks).values({ documentId, chunkIndex: 0, content });
    const citations = sealCitations([knowledgeCitation({ documentId, documentTitle: title, content })]);
    const sessionId = marker;
    for (const turn of [1, 2]) await db.insert(schema.chatMessages).values([
      { userId: accounts[0]!.id, sessionId, requestId: `${marker}-${turn}`, role: "user", content: `协议轮次 ${turn}` },
      { userId: accounts[0]!.id, sessionId, requestId: `${marker}-${turn}`, role: "assistant", content: `已保存的协议回答 ${turn}[1]。`, citations }
    ]);
    const [expert] = await db.insert(schema.experts).values({ name: "来源测试专家", title: "教授", institution: "测试大学", subject: "哲学", researchAreas: ["逻辑学"], email: "private@example.invalid" });
    expertId = Number(expert.insertId);
    const [resource] = await db.insert(schema.resources).values({ title: "来源测试资源", subject: "哲学", resourceType: "paper", status: "published", author: "来源测试专家", url: "https://example.invalid/not-an-automatic-redirect" });
    resourceId = Number(resource.insertId);
    const [catalog] = await db.insert(schema.subjectDatabases).values({ name: "来源测试目录", subject: "哲学", databaseType: "journal", publisher: "测试机构", status: "published" });
    catalogId = Number(catalog.insertId);
    const catalogCitation = sealCitations([{ title: "来源测试目录", source: { kind: "platform", nodeType: "journal", entityId: String(catalogId) } }])[0]!;
    await db.update(schema.chatMessages).set({ citations: [...citations, catalogCitation] }).where(and(eq(schema.chatMessages.sessionId, sessionId), eq(schema.chatMessages.userId, accounts[0]!.id), eq(schema.chatMessages.role, "assistant")));
    await db.update(schema.graphBuilds).set({ status: "retired" }).where(eq(schema.graphBuilds.status, "active"));
    await db.insert(schema.graphBuilds).values({ version, status: "active", nodeCount: 3, edgeCount: 4, finishedAt: new Date() });
    await db.insert(schema.graphNodes).values([
      { graphVersion: version, nodeType: "resource", entityId: String(resourceId), label: "来源测试资源", normalizedLabel: "来源测试资源", subject: "哲学", degree: 2 },
      { graphVersion: version, nodeType: "expert", entityId: String(expertId), label: "来源测试专家", normalizedLabel: "来源测试专家", subject: "哲学", degree: 1 },
      { graphVersion: version, nodeType: "subject", entityId: "哲学", label: "哲学", normalizedLabel: "哲学", subject: "哲学", degree: 1 }
    ]);
    const nodes = await db.select().from(schema.graphNodes).where(eq(schema.graphNodes.graphVersion, version));
    const nodeId = (type: string) => nodes.find((node) => node.nodeType === type)!.id;
    for (const edge of [
      { dstId: nodeId("subject"), edgeType: "belongs_to", evidenceType: "db_field", evidenceId: `resources.${resourceId}.subject`, confidence: "1.00" },
      { dstId: nodeId("expert"), edgeType: "authored_by", evidenceType: "field_match", evidenceId: `resources.${resourceId}.author`, confidence: "0.90" }
    ]) await db.insert(schema.graphEdges).values([
      { ...edge, srcId: nodeId("resource"), graphVersion: version, directed: 1 },
      { ...edge, srcId: edge.dstId, dstId: nodeId("resource"), graphVersion: version, directed: 0 }
    ]);
    invalidateGraphVersionCache();
    return { db, schema, accounts, documentId, resourceId, expertId, catalogId, catalogCitationId: catalogCitation.sourceId!, version, title, content, sessionId, citationId: sourceId(citations[0]!.source!), cleanup };
  } catch (error) { await cleanup(); throw error; }
}
