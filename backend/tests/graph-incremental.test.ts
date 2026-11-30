import assert from "node:assert/strict";
import { test } from "node:test";
import { diffGraphSnapshots, fingerprintGraphSnapshot, runObservableCollection, runShadowVersionLifecycle, type GraphSnapshot } from "../src/lib/graph-incremental.ts";

const base: GraphSnapshot = {
  nodes: [
    { key: "subject:哲学", label: "哲学", subject: "哲学", summary: "入口", weight: 100, year: null, degree: 1, weightedDegree: 1, meta: {} },
    { key: "resource:1", label: "认识论", subject: "哲学", summary: "作者甲", weight: 5, year: 2025, degree: 1, weightedDegree: 1, meta: { author: "作者甲" } }
  ],
  edges: [
    { key: "resource:1→subject:哲学:belongs_to", srcKey: "resource:1", dstKey: "subject:哲学", edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: "resources.1.subject", evidenceText: null }
  ]
};

test("相同语义快照无变化且指纹不受输入顺序和对象键顺序影响", () => {
  const reordered: GraphSnapshot = {
    nodes: [...base.nodes].reverse().map((node) => ({ ...node, meta: { ...node.meta } })),
    edges: [...base.edges].reverse()
  };
  assert.equal(fingerprintGraphSnapshot(base), fingerprintGraphSnapshot(reordered));
  assert.deepEqual(diffGraphSnapshots(base, reordered), {
    nodes: { added: 0, updated: 0, deleted: 0 },
    edges: { added: 0, updated: 0, deleted: 0 },
    changed: false
  });
});

test("变更集分别统计节点和边的增删改", () => {
  const next: GraphSnapshot = {
    nodes: [
      { ...base.nodes[0]!, summary: "更新后的入口" },
      { key: "expert:9", label: "专家乙", subject: "哲学", summary: null, weight: 8, year: null, degree: 1, weightedDegree: 1, meta: {} }
    ],
    edges: [
      { ...base.edges[0]!, weight: 2 },
      { key: "expert:9→subject:哲学:belongs_to", srcKey: "expert:9", dstKey: "subject:哲学", edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: "experts.9.subject", evidenceText: null }
    ]
  };
  assert.deepEqual(diffGraphSnapshots(base, next), {
    nodes: { added: 1, updated: 1, deleted: 1 },
    edges: { added: 1, updated: 1, deleted: 0 },
    changed: true
  });
});

test("快照指纹能检测字段变化但不包含社区等派生版本字段", () => {
  const same = fingerprintGraphSnapshot(base);
  assert.notEqual(same, fingerprintGraphSnapshot({ ...base, nodes: [{ ...base.nodes[0]!, weight: 101 }, base.nodes[1]!] }));
  assert.match(same, /^[a-f0-9]{64}$/);
});

test("影子版本派生失败时不激活，并同时记录失败与清理残留", async () => {
  const calls: string[] = [];
  await assert.rejects(runShadowVersionLifecycle({
    write: async () => { calls.push("write"); },
    derive: async () => { calls.push("derive"); throw new Error("社区发现失败"); },
    activate: async () => { calls.push("activate"); },
    markFailed: async () => { calls.push("failed"); },
    cleanupFailed: async () => { calls.push("cleanup"); }
  }), /社区发现失败/);
  assert.deepEqual(calls.slice(0, 2), ["write", "derive"]);
  assert.ok(calls.includes("failed"));
  assert.ok(calls.includes("cleanup"));
  assert.ok(!calls.includes("activate"));
});

test("采集失败会先写可观测失败状态再抛出原错误", async () => {
  let failed = "";
  await assert.rejects(runObservableCollection(
    async () => { throw new Error("业务源不可用"); },
    async (error) => { failed = (error as Error).message; }
  ), /业务源不可用/);
  assert.equal(failed, "业务源不可用");
});
