import assert from "node:assert/strict";
import { test } from "node:test";
import { chatRouter } from "../src/api/chat.ts";
import { publicChatCitations, resolveChatSource, sealCitations, type ChatSourceReader } from "../src/lib/chat-sources.ts";
import { knowledgeCitation, sourceId } from "../src/lib/source-contract.ts";
import { citationHref, isSourceDetailPath } from "../../frontend/src/lib/citation-links.ts";

const citation = sealCitations([knowledgeCitation({ documentId: 42, documentTitle: "本地协议夹具", content: "可引用段落" })])[0]!;
const id = citation.sourceId!;

test("owner-bound durable references survive two turns, history serialization and reconnect", async () => {
  const messages = [{ userId: 7, citations: [citation] }, { userId: 7, citations: [citation] }];
  let sourceReads = 0;
  const reader: ChatSourceReader = {
    savedCitations: async (userId, requested) => messages.find((message) => message.userId === userId && message.citations.some((item) => item.sourceId === requested))?.citations,
    knowledge: async () => { sourceReads++; return { kind: "knowledge", title: "本地协议夹具", excerpt: "可引用段落" }; },
    platform: async () => { throw new Error("must not cross into another source namespace"); }
  };
  for (const message of messages) {
    const publicCitations = publicChatCitations(JSON.parse(JSON.stringify(message.citations)));
    assert.deepEqual(publicCitations, [{ title: "本地协议夹具", sourceId: id }]);
    assert.equal(citationHref(publicCitations[0]!), `/chat/sources/${id}`);
    assert.equal((await resolveChatSource(7, id, reader)).excerpt, "可引用段落");
  }
  assert.equal(sourceReads, 2);
  await assert.rejects(resolveChatSource(8, id, reader), { code: "NOT_FOUND" });
  await assert.rejects(resolveChatSource(7, "b".repeat(64), reader), { code: "NOT_FOUND" });
  assert.equal(sourceReads, 2, "unauthorized requests must not read source content");
});

test("withdrawn, replaced and forged sources fail closed without content or URL", async () => {
  const reader: ChatSourceReader = { savedCitations: async () => [citation], knowledge: async () => null, platform: async () => null };
  await assert.rejects(resolveChatSource(7, id, reader), { code: "NOT_FOUND", message: "来源已撤回、无权访问或已失效" });
  const forged = { ...citation, source: { kind: "knowledge", documentId: 999, digest: "a".repeat(64) } };
  await assert.rejects(resolveChatSource(7, id, { ...reader, savedCitations: async () => [forged] }), { code: "NOT_FOUND" });
  assert.deepEqual(publicChatCitations([forged]), [{ title: citation.title, unavailable: true }]);
  assert.deepEqual(publicChatCitations([{ title: "旧记录", documentId: 42, url: "https://example.org" }]), [{ title: "旧记录", unavailable: true }]);
});

test("new source endpoint rejects anonymous callers and extra fields before database access", async () => {
  const guest = chatRouter.createCaller({ user: null, authMethod: null });
  await assert.rejects(guest.source({ sourceId: id }), { code: "UNAUTHORIZED" });
  for (const role of ["user", "expert", "admin"] as const) {
    const caller = chatRouter.createCaller({ user: { id: 7, name: "fixture", role }, authMethod: "local" });
    await assert.rejects(caller.source({ sourceId: id, ownerId: 8 } as never), { code: "BAD_REQUEST" });
    await assert.rejects(caller.source({ sourceId: "research:42" }), { code: "BAD_REQUEST" });
  }
});

test("citation navigation rejects scripts, private hosts, open redirects and forged source ids", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,test", "//evil.invalid", "/admin", "https://u:p@example.org", "http://127.0.0.1", "http://[::1]", "http://service.internal", "http://host.local."]) {
    assert.equal(citationHref({ title: "test", url }), null, url);
  }
  assert.equal(citationHref({ title: "test", sourceId: "../elsewhere", url: "https://example.org" }), null);
  assert.equal(citationHref({ title: "test", sourceId: id, url: "https://evil.invalid" }), `/chat/sources/${id}`);
  assert.equal(isSourceDetailPath("/resources/db-resource-4?redirect=https://evil.invalid"), false);
  assert.equal(isSourceDetailPath("/resources/db-resource-4"), true);
  assert.equal(sourceId(citation.source!), id);
});
