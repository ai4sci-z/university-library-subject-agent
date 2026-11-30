import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeRelationEvidence, evidenceSourceKey, type PlatformSource } from "../src/lib/graph-sources.ts";

const expert: PlatformSource = { key: "expert:9", title: "张教授", subject: "哲学", summary: "教授", fields: { subject: "哲学", researchAreas: ["逻辑学"] }, source: { kind: "platform", nodeType: "expert", entityId: "9" }, detailUrl: "/experts/db-expert-9" };
const resource: PlatformSource = { key: "resource:4", title: "逻辑学研究", subject: "哲学", summary: "张教授", fields: { subject: "哲学", author: "张教授" }, source: { kind: "platform", nodeType: "resource", entityId: "4" }, detailUrl: "/resources/db-resource-4" };
const sources = new Map([expert, resource].map((item) => [item.key, item]));

test("db_field exposes the actual field and authorized source, independent of edge direction", () => {
  const edge = { edgeType: "researches", evidenceType: "db_field", evidenceId: "experts.9.researchAreas", evidenceText: null };
  const result = authorizeRelationEvidence(edge, ["expert:9", "area:逻辑学"], sources);
  assert.equal(result?.evidenceId, "experts.9.researchAreas");
  assert.match(result!.evidenceText, /逻辑学/);
  assert.equal(result?.detailUrl, "/experts/db-expert-9");
  assert.deepEqual(authorizeRelationEvidence(edge, ["area:逻辑学", "expert:9"], sources), result);
  assert.equal(authorizeRelationEvidence(edge, ["expert:9", "area:已删除方向"], sources), null);
});

test("field_match remains an inference and never replays withdrawn evidence text", () => {
  const edge = { edgeType: "authored_by", evidenceType: "field_match", evidenceId: "resources.4.author", evidenceText: "WITHDRAWN_PRIVATE_METADATA" };
  const result = authorizeRelationEvidence(edge, ["resource:4", "expert:9"], sources);
  assert.match(result!.evidenceText, /张教授.*推断/);
  assert.doesNotMatch(result!.evidenceText, /WITHDRAWN/);
  assert.equal(result?.detailUrl, "/resources/db-resource-4");
  assert.equal(authorizeRelationEvidence(edge, ["resource:4", "expert:9"], new Map([[expert.key, expert]])), null);
  assert.equal(authorizeRelationEvidence(edge, ["resource:4", "expert:9"], new Map([[resource.key, resource]])), null);
  assert.equal(authorizeRelationEvidence({ ...edge, evidenceId: "resources.4.secret" }, ["resource:4", "expert:9"], sources), null);
  assert.equal(authorizeRelationEvidence({ ...edge, evidenceType: "model_generated" }, ["resource:4", "expert:9"], sources), null);
});

test("unknown namespaces, research IDs and evidence for a different node cannot become sources", () => {
  for (const id of ["research_sources.4.subject", "resources.4.url", "resources.4.subject/../secret", "resources.0.subject"]) assert.equal(evidenceSourceKey(id), null);
  assert.equal(authorizeRelationEvidence({ edgeType: "belongs_to", evidenceType: "db_field", evidenceId: "resources.4.subject", evidenceText: null }, ["expert:9", "subject:哲学"], sources), null);
});
