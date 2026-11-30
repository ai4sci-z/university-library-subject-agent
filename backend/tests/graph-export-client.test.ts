import assert from "node:assert/strict";
import { test } from "node:test";
import { graphExportReadiness, createGraphRequestGuard, performAuditedGraphDownload, graphFileDigest } from "../../frontend/src/lib/graph-export.ts";

const overview = { data: { ready: true, version: 7 }, isPending: false, isFetching: false, isError: false };
const graph = { data: { version: 7 }, isPending: false, isFetching: false, isError: false };

test("graph export requires successful settled responses with the same version, including background refreshes", () => {
  assert.deepEqual(graphExportReadiness(overview, graph), { ready: true, version: 7, reason: "ready" });
  for (const flag of ["isPending", "isFetching", "isError"] as const) {
    assert.equal(graphExportReadiness({ ...overview, [flag]: true }, graph).ready, false);
    assert.equal(graphExportReadiness(overview, { ...graph, [flag]: true }).ready, false);
  }
  assert.equal(graphExportReadiness(overview, { ...graph, data: { version: 8 } }).reason, "version");
  assert.equal(graphExportReadiness({ ...overview, data: undefined }, graph).ready, false);
});

test("center A to B to A and query refresh invalidate outstanding reads and exports", () => {
  const guard = createGraphRequestGuard();
  guard.update(["A", 7]);
  const first = guard.capture();
  guard.update(["A", 7]);
  assert.equal(guard.isCurrent(first), true);
  guard.update(["B", 7]); guard.update(["A", 7]);
  assert.equal(guard.isCurrent(first), false);
  const second = guard.capture(); guard.invalidate();
  assert.equal(guard.isCurrent(second), false);
});

test("all graph download kinds wait for audit; metadata never carries file text, titles or query", async () => {
  for (const [kind, format] of [["visible-subgraph", "json"], ["visible-relations", "csv"], ["search-evidence", "json"], ["search-evidence", "csv"]] as const) {
    const order: string[] = [];
    await performAuditedGraphDownload({ text: "PRIVATE_FILE_TEXT", kind, format, graphVersion: 7,
      nodeCount: 2, edgeCount: 1, evidenceCount: 0 }, {
      isCurrent: () => true,
      digest: async (text) => { assert.equal(text, "PRIVATE_FILE_TEXT"); return "a".repeat(64); },
      audit: async (input) => { order.push("audit"); assert.equal(JSON.stringify(input).includes("PRIVATE"), false);
        return { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 7 }; },
      download: () => { order.push("download"); }
    });
    assert.deepEqual(order, ["audit", "download"]);
  }
});

test("audit failure, version conflict and stale callbacks never download", async () => {
  const file = { text: "fixture", kind: "visible-subgraph" as const, format: "json" as const,
    graphVersion: 7, nodeCount: 2, edgeCount: 1, evidenceCount: 0 };
  let downloads = 0;
  const dependencies = { isCurrent: () => true, digest: async () => "a".repeat(64), download: () => { downloads++; } };
  await assert.rejects(performAuditedGraphDownload(file, { ...dependencies, audit: async () => { throw new Error("audit failed"); } }));
  await assert.rejects(performAuditedGraphDownload(file, { ...dependencies, audit: async () => ({ recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 8 }) }));
  let current = true;
  assert.equal(await performAuditedGraphDownload(file, { ...dependencies, isCurrent: () => current,
    audit: async () => { current = false; return { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 7 }; }
  }), false);
  assert.equal(downloads, 0);
});

test("HTTPS digest matches file bytes; ordinary HTTP without Web Crypto still waits for an honest audit", async () => {
  assert.equal(await graphFileDigest("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(await graphFileDigest("abc", {} as Crypto), null);
  assert.equal(await graphFileDigest("abc", { subtle: { digest: async () => { throw new Error("unavailable"); } } } as unknown as Crypto), null);
  let downloaded = false;
  await performAuditedGraphDownload({ text: "abc", kind: "visible-subgraph", format: "json", graphVersion: 7,
    nodeCount: 1, edgeCount: 0, evidenceCount: 0 }, {
    digest: (text) => graphFileDigest(text, {} as Crypto), isCurrent: () => true,
    audit: async (input) => { assert.equal(downloaded, false); assert.equal(input.sha256, null); assert.equal(input.digestUnavailable, true);
      return { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 7 }; },
    download: () => { downloaded = true; }
  });
  assert.equal(downloaded, true);
});

test("a refresh while hashing stops before audit and an unverified receipt never permits download", async () => {
  const file = { text: "fixture", kind: "visible-subgraph" as const, format: "json" as const,
    graphVersion: 7, nodeCount: 2, edgeCount: 1, evidenceCount: 0 };
  let audits = 0;
  let downloads = 0;
  let current = true;
  const dependencies = {
    isCurrent: () => current, digest: async () => { current = false; return null; },
    audit: async () => { audits++; return { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 7 }; },
    download: () => { downloads++; }
  };
  assert.equal(await performAuditedGraphDownload(file, dependencies), false);
  assert.equal(audits, 0);
  current = true;
  for (const patch of [{ recorded: false }, { semantics: "server_verified" }, { contentVerified: true }]) {
    await assert.rejects(performAuditedGraphDownload(file, { ...dependencies, digest: async () => null,
      audit: async () => ({ recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: 7, ...patch }) }));
  }
  assert.equal(downloads, 0);
});
