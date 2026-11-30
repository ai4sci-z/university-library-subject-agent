import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import mysql from "mysql2/promise";

export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export async function rows(connection: mysql.Connection, sql: string, values: unknown[] = []) {
  const [result] = await connection.query<mysql.RowDataPacket[]>(sql, values);
  return result.map((row) => ({ ...row }));
}

export async function insert(connection: mysql.Connection, table: string, value: Record<string, string | number | boolean | null>) {
  await connection.query(`insert into ${mysql.escapeId(table)} set ?`, value);
}

export async function databaseContents(connection: mysql.Connection, omitColumns: string[] = [], expectedTableCount = 105) {
  const tables = await rows(connection, `select table_name as name from information_schema.tables
    where table_schema=database() and table_name<>'__drizzle_migrations' order by table_name`);
  const contents: Record<string, string[]> = {};
  for (const table of tables) {
    const data = await rows(connection, `select * from ${mysql.escapeId(table.name as string)}`);
    contents[table.name] = data.map((row) => {
      if (table.name === "agent_run_replans") for (const column of omitColumns) delete row[column];
      return JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))));
    }).sort();
  }
  assert.equal(Object.keys(contents).length, expectedTableCount, "Application table count must match the migration boundary");
  return contents;
}

export function replan(id: number, targetNodeKey: string | null, scope?: string | null) {
  const constraint = `Preserve the frozen evidence and revise node ${id}.`;
  return {
    id, public_id: randomUUID(), project_id: 1, run_id: 1, plan_id: 1,
    base_plan_version_id: 1, base_plan_content_hash: sha256("plan-1"),
    candidate_plan_version_id: id + 1, candidate_plan_content_hash: sha256(`plan-${id + 1}`),
    target_node_key: targetNodeKey, ...(scope === undefined ? {} : { scope }),
    constraint_text: constraint, constraint_hash: sha256(constraint), constraint_bytes: Buffer.byteLength(constraint),
    impact_hash: sha256(`impact-${id}`), base_run_version: 5, base_binding_version: 2,
    request_key: `replan-${id}`, request_hash: sha256(`request-${id}`), created_by: 1,
    created_at: "2026-09-18 01:02:03", updated_at: "2026-09-18 04:05:06"
  };
}

export async function seedHistory(connection: mysql.Connection) {
  await insert(connection, "users", { id: 1, name: "Migration fixture", email: "migration-0057@example.test" });
  await insert(connection, "research_projects", { id: 1, owner_id: 1, title: "Frozen research history" });
  await insert(connection, "research_manuscripts", { id: 1, project_id: 1, title: "Historical manuscript", created_by: 1 });
  await insert(connection, "manuscript_revisions", {
    id: 1, project_id: 1, manuscript_id: 1, revision_no: 1,
    content_hash: sha256("manuscript"), idempotency_key: "revision-1", created_by: 1
  });
  await insert(connection, "research_plans", {
    id: 1, public_id: randomUUID(), project_id: 1, manuscript_id: 1, input_revision_id: 1,
    title: "Historical plan", objective: "Preserve frozen evidence", constraints: JSON.stringify(["Original constraint"]),
    requested_deliverable: JSON.stringify({ kind: "draft" }), request_key: "plan-1", request_hash: sha256("plan"), created_by: 1
  });
  for (let id = 1; id <= 8; id++) {
    await insert(connection, "research_plan_versions", {
      id, public_id: randomUUID(), project_id: 1, plan_id: 1, version_no: id,
      parent_version_id: id === 1 ? null : 1, status: id === 1 ? "approved" : "draft",
      content_hash: sha256(`plan-${id}`), plan_json: JSON.stringify({ schemaVersion: 1, constraints: [`Frozen version ${id}`] }),
      topological_order: JSON.stringify(["retrieve", "draft"]), model_alias: "deterministic",
      prompt_version: "migration-fixture-v1", schema_contract_version: "research-plan-v1",
      request_key: `version-${id}`, request_hash: sha256(`version-request-${id}`), created_by: 1
    });
  }
  await connection.query("update research_plans set current_version_id=1 where id=1");
  await insert(connection, "agent_runs", {
    id: 1, public_id: randomUUID(), user_id: 1, session_id: "migration-0057", request_key: "run-1",
    goal: "Preserve node outputs", status: "paused", version: 5, state: JSON.stringify({ schemaVersion: 1, history: ["frozen"] })
  });
  await insert(connection, "agent_run_research_bindings", {
    run_id: 1, project_id: 1, manuscript_id: 1, input_revision_id: 1, plan_id: 1, plan_version_id: 1,
    plan_content_hash: sha256("plan-1"), version: 2, replan_count: 1, constraint_bytes: 80
  });
  for (const [index, key] of ["retrieve", "draft"].entries()) {
    await insert(connection, "research_plan_node_runs", {
      id: index + 1, public_id: randomUUID(), project_id: 1, run_id: 1, plan_id: 1, plan_version_id: 1,
      node_key: key, ordinal: index, kind: key, status: "succeeded", version: 3, attempt: 1,
      dependency_keys: JSON.stringify(index ? ["retrieve"] : []), node_spec_hash: sha256(key),
      execution_basis_hash: sha256(`basis-${key}`), execution_input_hash: sha256(`input-${key}`),
      checkpoint_version: 1, checkpoint: JSON.stringify({ version: 1, completed: true }),
      max_tokens: 1000, max_wall_time_ms: 10000, max_tool_calls: 2,
      output_kind: "text", output_content: `Historical ${key} output\nSecond line.`, output_hash: sha256(`output-${key}`),
      started_at: "2026-09-18 01:00:00", completed_at: "2026-09-18 01:01:00"
    });
  }
  for (const [index, status] of ["proposed", "approved", "rejected"].entries()) {
    const id = index + 1;
    await insert(connection, "agent_run_replans", {
      ...replan(id, "draft"), status,
      ...(status === "proposed" ? {} : {
        decision_key: `decision-${id}`, decision_hash: sha256(`decision-${id}`), decided_by: 1,
        decision_reason: `Historical ${status} decision`, decided_at: "2026-09-18 04:05:00"
      })
    });
    for (const [ordinal, key] of ["retrieve", "draft"].entries()) {
      await insert(connection, "agent_run_replan_nodes", {
        project_id: 1, run_id: 1, replan_id: id, node_key: key, ordinal, base_node_run_id: ordinal + 1,
        direct_changed: ordinal === 1, affected: ordinal === 1, reusable: ordinal === 0,
        base_node_spec_hash: sha256(key), candidate_node_spec_hash: sha256(`${id}-${key}`),
        base_execution_basis_hash: sha256(`basis-${key}`),
        candidate_execution_basis_hash: sha256(ordinal === 0 ? `basis-${key}` : `candidate-${id}-${key}`)
      });
    }
    await insert(connection, "agent_run_commands", {
      public_id: randomUUID(), project_id: 1, run_id: 1, replan_id: id, command_type: "replan",
      request_key: `command-${id}`, request_hash: sha256(`command-${id}`), expected_run_version: 5,
      status: "applied", actor_id: 1, safe_result: JSON.stringify({ replanId: id, status }), applied_at: "2026-09-18 04:05:00"
    });
  }
}
