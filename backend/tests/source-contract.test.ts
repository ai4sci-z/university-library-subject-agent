import assert from "node:assert/strict";
import { test } from "node:test";
import { citationSourceSchema, knowledgeCitation, sourceId, sourceDetailPath } from "../src/lib/source-contract.ts";
import { validateHarnessOutput, validateHarnessToolResult } from "../src/lib/harness-output.ts";

test("knowledge identities survive serialization and distinguish excerpts with the same title", () => {
  const first = knowledgeCitation({ documentId: 4, documentTitle: "同名资料", content: "第一段" });
  const second = knowledgeCitation({ documentId: 4, documentTitle: "同名资料", content: "第二段" });
  assert.notEqual(sourceId(first.source), sourceId(second.source));
  assert.equal(sourceId(first.source), sourceId(JSON.parse(JSON.stringify(first.source))));
  const result = validateHarnessOutput({ answer: "第一段[1]。第二段[2]。", citations: [first, second] });
  assert.equal(result.citations.length, 2);
  assert.deepEqual(result.citations.map((item) => item.source), [first.source, second.source]);
});

test("source contract cannot encode research IDs, arbitrary URLs, paths or privileged fields", () => {
  for (const value of [
    { kind: "research", documentId: 1 },
    { kind: "platform", nodeType: "resource", entityId: "../1" },
    { kind: "platform", nodeType: "resource", entityId: "1", url: "https://attacker.invalid" },
    { kind: "knowledge", documentId: 1, digest: "a".repeat(64), ownerId: 3 }
  ]) assert.equal(citationSourceSchema.safeParse(value).success, false);
  assert.equal(sourceDetailPath("resource", "42"), "/resources/db-resource-42");
  assert.equal(sourceDetailPath("journal", "42"), "/journals/db-journal-42");
  assert.equal(sourceDetailPath("news", "42"), "/frontier/db-frontier-42");
  assert.equal(sourceDetailPath("resource", "//evil"), undefined);
});

test("tool output validation preserves server-issued platform provenance", () => {
  const source = { kind: "platform", nodeType: "expert", entityId: "9" } as const;
  const result = validateHarnessToolResult({ tool: "experts", label: "专家", lines: ["字段资料"], citations: [{ title: "同名专家", source }] });
  assert.deepEqual(result.result?.citations, [{ title: "同名专家", source }]);
});
