import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { TRPCError } from "@trpc/server";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { db, pool } from "../src/db/client.ts";
import * as s from "../src/db/schema.ts";
import { generatedPlanContentVisible, assertGeneratedPlanContentVisible } from "../src/lib/research-generated-plan-visibility.ts";
import { hashReplanInput } from "../src/lib/research-replan-generation-contract.ts";
import { refresh, validFrozenReplanInput } from "./fixtures/replan-generation.ts";

beforeEach((t) => {
  const blocked = () => { throw new Error("Visibility unit tests forbid database and network access"); };
  for (const method of ["select", "insert", "update", "delete", "transaction"] as const) t.mock.method(db, method, blocked);
  for (const method of ["query", "execute", "getConnection"] as const) t.mock.method(pool, method, blocked);
  t.mock.method(globalThis, "fetch", blocked);
});

type Version = { id: number; planId: number; parentId: number | null; modelAlias: string; promptVersion: string };
type ReadDatabase = Parameters<typeof generatedPlanContentVisible>[0];

function fixture() {
  const frozen = validFrozenReplanInput();
  frozen.binding.contextPacketId = null;
  frozen.binding.contextPacketHash = null;
  frozen.contextEvidence = [];
  refresh(frozen);
  const projectId = frozen.binding.projectId;
  const planId = frozen.binding.planId;
  const version = (id: number, parentId: number | null, mode: "revise" | "generated" | "manual"): Version => ({
    id, planId, parentId,
    modelAlias: mode === "revise" ? "deterministic-v1" : mode === "generated" ? "replan-fixture" : "deterministic-replan-v1",
    promptVersion: mode === "revise" ? "research-plan-deterministic-v1"
      : mode === "generated" ? "research-replan-generation-json.v1" : "research-runtime-constraint-v1"
  });
  const versions = [version(7, null, "revise"), version(8, 7, "generated"), version(9, 8, "manual"),
    version(10, 9, "manual"), version(11, 10, "revise"), version(12, 11, "manual"), version(13, 7, "manual")];
  const origins = [{ replanId: 21, versionId: 8 }];
  const job = { frozenInput: frozen, inputHash: hashReplanInput(frozen), runId: frozen.run.id, createdBy: frozen.run.userId,
    baseRunVersion: frozen.run.version, projectId, baseBindingVersion: frozen.binding.version, planId,
    basePlanVersionId: frozen.binding.planVersionId, basePlanContentHash: frozen.binding.planContentHash,
    targetNodeRunId: frozen.draft.id };
  const state = { sourceWithdrawn: false, memberPresent: true, sourceReads: 0, bindingPresent: true };
  const snapshot = frozen.sources[0]!;
  const dialect = new MySqlDialect();

  // Only data reads are mocked. Production code decides ancestry and source visibility.
  const database = { select(fields?: Record<string, unknown>) {
    let table: unknown;
    let joined: unknown;
    let params: unknown[] = [];
    const rows = (): unknown[] => {
      if (table === s.researchPlanVersions) {
        if (fields && "parentId" in fields) {
          assert.deepEqual(params, [projectId, planId]);
          return versions;
        }
        assert.equal(params[0], projectId);
        return versions.filter((row) => row.id === params[1]);
      }
      if (table === s.researchReplanGenerationJobs && joined === s.agentRunReplans) {
        assert.deepEqual(params, [projectId, planId, projectId, planId]);
        return origins;
      }
      if (table === s.researchReplanGenerationJobs) {
        assert.equal(params.length, 1);
        return origins.some((row) => row.replanId === params[0]) ? [job] : [];
      }
      if (table === s.projectMembers) {
        assert.deepEqual(params, [projectId, frozen.run.userId]);
        return state.memberPresent ? [{ role: "owner" }] : [];
      }
      if (table === s.agentRunResearchSources) {
        assert.deepEqual(params, [frozen.run.id]);
        return state.bindingPresent ? [{ projectId, sourceSnapshotId: snapshot.sourceSnapshotId }] : [];
      }
      if (table === s.sourceSnapshots) {
        assert.deepEqual(params, [projectId, snapshot.sourceSnapshotId]);
        return [{ id: snapshot.sourceSnapshotId, sourceId: 41, objectId: null,
          provider: snapshot.provider, contentHash: snapshot.contentHash }];
      }
      if (table === s.researchSources) {
        assert.deepEqual(params, [projectId, 41]);
        state.sourceReads += 1;
        return [{ id: 41, title: snapshot.title, doi: snapshot.doi, archivedAt: state.sourceWithdrawn ? new Date(0) : null }];
      }
      if (table === s.researchCorpusSources) {
        assert.deepEqual(params, [projectId, 41]);
        return [];
      }
      throw new Error("Unexpected read in visibility fixture");
    };
    const query = {
      from(value: unknown) { table = value; return query; },
      innerJoin(value: unknown) { joined = value; return query; },
      where(predicate: Parameters<MySqlDialect["sqlToQuery"]>[0]) { params = dialect.sqlToQuery(predicate).params; return query; },
      orderBy() { return query; }, for() { return query; }, limit() { return query; },
      then(resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) {
        return Promise.resolve().then(rows).then(resolve, reject);
      }
    };
    return query;
  } } as unknown as ReadDatabase;
  return { database, projectId, state, versions, origins, job };
}

test("withdrawal hides the generated version and inheriting manual and approval-policy descendants", async () => {
  const f = fixture();
  for (const versionId of [8, 9, 10]) assert.equal(await generatedPlanContentVisible(f.database, f.projectId, versionId), true);
  f.state.sourceWithdrawn = true;
  for (const versionId of [8, 9, 10]) {
    assert.equal(await generatedPlanContentVisible(f.database, f.projectId, versionId), false);
    await assert.rejects(assertGeneratedPlanContentVisible(f.database, f.projectId, versionId),
      (error: unknown) => error instanceof TRPCError && error.code === "CONFLICT");
  }
  assert.ok(f.state.sourceReads > 0, "The real source-visibility path must be exercised");
});

test("ordinary revise cuts inherited instructions for itself and later descendants without hiding siblings", async () => {
  const f = fixture();
  f.state.sourceWithdrawn = true;
  for (const versionId of [7, 11, 12, 13]) {
    assert.equal(await generatedPlanContentVisible(f.database, f.projectId, versionId), true);
  }
  assert.equal(f.state.sourceReads, 0, "Independent instructions do not depend on the withdrawn origin");
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 10), false);
});

test("a later generated proposal after ordinary revise starts a new visibility dependency", async () => {
  const f = fixture();
  f.versions.push({ ...f.versions[1]!, id: 14, parentId: 12 });
  f.origins.push({ replanId: 22, versionId: 14 });
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 14), true);
  f.state.sourceWithdrawn = true;
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 14), false);
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 12), true);
});

test("missing membership or frozen source bindings hides inherited advice without a source read", async () => {
  for (const key of ["memberPresent", "bindingPresent"] as const) {
    const f = fixture();
    f.state[key] = false;
    assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 9), false);
    assert.equal(f.state.sourceReads, 0);
    assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 11), true);
  }
});

test("the revise boundary requires both exact provenance fields and never skips its own origin", async () => {
  for (const field of ["modelAlias", "promptVersion"] as const) {
    const f = fixture();
    f.state.sourceWithdrawn = true;
    f.versions.find((row) => row.id === 11)![field] = "other";
    assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 12), false);
  }
  const f = fixture();
  f.state.sourceWithdrawn = true;
  f.origins.push({ replanId: 22, versionId: 11 });
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 11), false);
});

test("broken ancestry and invalid frozen input fail closed", async () => {
  const f = fixture();
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 999), false);
  const descendant = f.versions.find((row) => row.id === 9)!;
  descendant.parentId = 999;
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 9), false);
  descendant.parentId = 10;
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 9), false);
  descendant.parentId = 8;
  f.job.inputHash = "0".repeat(64);
  assert.equal(await generatedPlanContentVisible(f.database, f.projectId, 9), false);
});
