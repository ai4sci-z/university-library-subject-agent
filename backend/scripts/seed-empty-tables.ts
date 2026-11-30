import { createHash } from "node:crypto";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../src/db/client.js";
import { env } from "../src/env.js";
import { seedMetadataQualityDemo } from "./seed-metadata-quality-demo.js";
import { seedGraphUpdateDemo } from "./seed-graph-update-demo.js";

type TableRow = { tableName: string };
type ColumnRow = {
  columnName: string;
  dataType: string;
  columnType: string;
  isNullable: "YES" | "NO";
  columnDefault: string | null;
  extraInfo: string;
  characterMaximumLength: number | null;
};
type PlanVersionRow = RowDataPacket & {
  id: number;
  projectId: number;
  planId: number;
  contentHash: string;
};
type ReplanRow = RowDataPacket & {
  id: number;
  projectId: number;
  planId: number;
  basePlanVersionId: number;
  candidatePlanContentHash: string;
};
type JudgePairRow = RowDataPacket & {
  id: number;
  projectId: number;
  evalRunId: number;
  runCaseId: number;
  candidateCallId: number;
  rubricHash: string;
};
type ModelCallRow = RowDataPacket & { id: number };

const now = new Date();
const demoText = "本地高校规模演示数据，用于 5173 联调和负责人验收。";
const wordMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const explicitValues: Record<string, unknown> = {
  "observations.content": demoText,
  "research_context_packet_items.chunk_id": 1,
  "research_summary_inputs.input_chunk_id": 1,
  // 0057 made the scope/target pairing an enforced invariant.  The generic
  // filler skips nullable columns, so a default `node` scope would otherwise
  // be paired with a NULL target and fail the local full-dataset seed.
  "agent_run_replans.scope": "node",
  "agent_run_replans.target_node_key": "demo-node"
};

function assertLocalOnly() {
  if (env.NODE_ENV === "production") {
    throw new Error("seed-empty-tables 仅允许本地/测试环境执行，生产环境拒绝灌入演示数据。");
  }
}

function hash(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

function demoUuid(input: string) {
  const raw = hash(input);
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20, 32)}`;
}

function truncate(value: string, maxLength: number | null) {
  if (!maxLength || value.length <= maxLength) return value;
  return value.slice(0, maxLength);
}

function enumValues(columnType: string) {
  const body = columnType.match(/^enum\((.*)\)$/)?.[1] ?? "";
  return Array.from(body.matchAll(/'((?:''|[^'])*)'/g)).map((match) => match[1].replace(/''/g, "'"));
}

function enumValue(table: string, column: string, columnType: string) {
  const values = enumValues(columnType);
  const preferred: Record<string, string> = {
    role: "user",
    status: values.includes("queued") ? "queued" : values.includes("pending") ? "pending" : values.includes("active") ? "active" : values[0],
    direction: "export",
    source_kind: "manuscript_revision",
    source_mime_type: "image/png",
    source_format: "png",
    media_type: "image/png",
    language: "python",
    validation_status: "passed",
    risk_level: "low",
    review_state: "not_required",
    trace_scope: "agent_binding",
    model_mode: values.includes("user") ? "user" : values[0],
    call_kind: "candidate",
    dispatch_state: "none",
    usage_source: "none",
    evaluator_type: "rule",
    direction_metric: "gte",
    item_kind: "chunk",
    input_kind: "chunk",
    maturity: "seed",
    proposal_kind: "manual"
  };
  if (table === "research_context_packet_items" && column === "decision") return "selected";
  if (table === "research_context_packet_items" && column === "reason") return "selected_direct";
  if (table === "research_revision_patch_items" && column === "decision") return "pending";
  if (column === "direction" && table === "research_eval_metrics") return "gte";
  return preferred[column] ?? values[0] ?? "demo";
}

function jsonValue(column: string) {
  if (column.includes("order")) return ["retrieve", "analyze", "draft", "review"];
  if (column.includes("formats")) return ["pdf", "docx", "txt", "markdown"];
  if (column.includes("constraints")) return ["仅使用可核验来源", "保留人工审批"];
  if (column.includes("deliverable")) return { kind: "manuscript", format: "docx", language: "zh-CN" };
  if (column.includes("scope")) return { corpora: ["demo-corpus"], subjects: ["交叉学科"] };
  if (column.includes("metrics")) return { coverage: 0.92, consistency: 0.88 };
  if (column.includes("document")) return { title: "本地演示 Python 分析脚本", code: "print('demo')" };
  if (column.includes("bbox")) return { x: 0, y: 0, width: 300, height: 200 };
  if (column.includes("state") || column.includes("checkpoint")) return { demo: true, phase: "ready" };
  if (column.includes("authors")) return ["测试作者甲", "测试作者乙"];
  if (column.includes("tags")) return ["本地演示", "学科服务"];
  if (column.includes("areas")) return ["知识组织", "智能检索"];
  return { demo: true, note: demoText };
}

function numericValue(table: string, column: string) {
  if (table === "research_eval_judge_pairs") {
    if (column === "candidate_call_id") return 1;
    if (column === "judge_ab_call_id") return 2;
    if (column === "judge_ba_call_id") return 3;
  }
  if (["start_offset", "quote_start"].includes(column)) return 0;
  if (["end_offset", "quote_end"].includes(column)) return 1;
  if (table === "research_eval_budget_reservations" && column.startsWith("reserved_")) {
    return column === "reserved_cost_micros" ? 1000000 : 4096;
  }
  if (column.startsWith("reserved_")) return 0;
  if (column === "max_judge_calls") return 2;
  if (table === "research_revision_patch_sets") {
    if (column === "patch_count") return 1;
    if (["decision_count", "accepted_count", "rejected_count"].includes(column)) return 0;
  }
  if (column === "pixel_count") return 960000;
  if (column.endsWith("_width") || column === "width" || column === "page_width" || column === "encoded_width" || column === "display_width") return 1200;
  if (column.endsWith("_height") || column === "height" || column === "page_height" || column === "encoded_height" || column === "display_height") return 800;
  if (column.includes("byte_size")) return 245760;
  if (column.includes("token")) return column.includes("max") || column.includes("reserved") ? 4096 : 256;
  if (column.includes("cost_micros")) return column.includes("max") || column.includes("reserved") ? 1000000 : 1200;
  if (column.includes("latency")) return 860;
  if (column.includes("confidence_ppm")) return 920000;
  if (column.includes("confidence")) return "0.92000";
  if (column.includes("coverage")) return "0.92000";
  if (column.includes("score") || column.includes("importance") || column === "value" || column === "threshold") return "0.900000";
  if (column.includes("attempt") && column !== "max_attempts") return 0;
  if (column === "max_attempts") return 2;
  if (column.includes("version") || column === "version_no" || column === "generation" || column === "revision_no") return 1;
  if (column.includes("ordinal") || column === "sort_order" || column === "chunk_index" || column === "page_index" || column === "call_no") return column === "call_no" ? 1 : 0;
  if (["x", "y", "left", "top"].includes(column) || /_(x|y|left|top)$/.test(column)) return 0;
  if (column.includes("max_tokens")) return 4096;
  if (column.includes("max_wall_time")) return 120000;
  if (column.includes("max_tool_calls")) return 4;
  if (column.includes("max_input") || column.includes("max_output")) return 20000;
  if (column.includes("reserved_input") || column.includes("reserved_output")) return 1200;
  if (column.includes("used") || column.includes("actual") || column.includes("count") || column.includes("total")) return 1;
  if (column.endsWith("_id") || column === "id" || column === "run_id" || column === "user_id") return 1;
  if (column.includes("year")) return 2026;
  return 1;
}

function stringValue(table: string, column: string, maxLength: number | null) {
  const constrained: Record<string, string> = {
    evidence_kind: "metadata",
    support_type: "supports",
    proposal_kind: "manual"
  };
  if (constrained[column]) return constrained[column];
  if (table === "research_claims" && column === "status") return "supported";
  if (column === "source_commit") return hash(`${table}:${column}`).slice(0, 40);
  if (column === "candidate_model_alias") return "demo-candidate-model";
  if (column === "judge_model_alias") return "demo-judge-model";
  if (column === "mime_type" && table.includes("word")) return wordMime;
  if (column === "input_mime_type") return wordMime;
  if (column.includes("sha256") || column.includes("hash") || column.endsWith("_key")) return hash(`${table}:${column}`);
  if (column === "public_id") return demoUuid(`${table}:${column}`);
  if (column.includes("url")) return "https://demo.local/university-library";
  if (column.includes("email")) return truncate(`${table.replaceAll("_", "-")}@demo.local`, maxLength);
  if (column.includes("phone")) return "010-00000000";
  if (column.includes("model")) return "demo-academic-model";
  if (column.includes("provider")) return "local-demo-provider";
  if (column.includes("version")) return "demo-v1";
  if (column.includes("policy")) return "local-demo-policy-v1";
  if (column.includes("schema")) return "local-demo-schema-v1";
  if (column.includes("toolchain")) return "local-demo-toolchain-v1";
  if (column.includes("filename")) return "本地演示论文材料.docx";
  if (column.includes("bucket")) return "local-demo-bucket";
  if (column.includes("storage_key")) return "local-demo/demo-object";
  if (column.includes("title")) return truncate("本地演示：高校图书馆学科智能体数据", maxLength);
  if (column.includes("name")) return truncate("本地演示数据", maxLength);
  if (column.includes("subject")) return "交叉学科";
  if (column.includes("content") || column.includes("summary") || column.includes("description") || column.includes("objective")) return truncate(demoText, maxLength);
  if (column.includes("locator")) return "第 1 页 / 摘要段";
  if (column.includes("kind")) return "demo";
  if (column.includes("type")) return "demo";
  return truncate(`demo-${table}-${column}`, maxLength);
}

function valueForColumn(table: string, column: ColumnRow) {
  const name = column.columnName;
  const explicitKey = `${table}.${name}`;
  if (Object.hasOwn(explicitValues, explicitKey)) return explicitValues[explicitKey];
  if (column.columnType.startsWith("enum(")) return enumValue(table, name, column.columnType);
  if (["json"].includes(column.dataType)) return JSON.stringify(jsonValue(name));
  if (["datetime", "timestamp", "date"].includes(column.dataType)) return now;
  if (["int", "bigint", "tinyint", "smallint", "mediumint"].includes(column.dataType)) {
    if (["orientation_normalized", "metadata_stripped", "static_image", "passed"].includes(name)) return 1;
    if (["review_required", "execution_performed", "executable_claim_allowed", "direct_changed", "affected", "reusable"].includes(name)) return 0;
    return numericValue(table, name);
  }
  if (["decimal", "double", "float"].includes(column.dataType)) return numericValue(table, name);
  if (["varchar", "char", "text", "mediumtext", "longtext"].includes(column.dataType)) {
    return stringValue(table, name, column.characterMaximumLength);
  }
  if (column.dataType.includes("blob")) return Buffer.from("local-demo");
  return stringValue(table, name, column.characterMaximumLength);
}

function shouldFillColumn(table: string, column: ColumnRow) {
  if (Object.hasOwn(explicitValues, `${table}.${column.columnName}`)) return true;
  const extra = column.extraInfo.toLowerCase();
  if (extra.includes("auto_increment") || extra.includes("generated")) return false;
  if (column.columnDefault !== null || column.isNullable === "YES") return false;
  return true;
}

async function setSessionVariable(statement: string) {
  try {
    await pool.query(statement);
  } catch {
    // 老 MySQL 可能不支持 check_constraint_checks；本地兜底脚本仍继续执行。
  }
}

async function tableCount(table: string) {
  const [rows] = await pool.query(`SELECT COUNT(*) AS value FROM \`${table}\``);
  return Number((rows as Array<{ value: number }>)[0]?.value ?? 0);
}

async function fillEmptyTable(table: string, columns: ColumnRow[]) {
  if (table.startsWith("__")) return false;
  if (await tableCount(table) > 0) return false;
  const fillable = columns.filter((column) => shouldFillColumn(table, column));
  if (!fillable.length) {
    await pool.query(`INSERT INTO \`${table}\` () VALUES ()`);
    return true;
  }
  const names = fillable.map((column) => `\`${column.columnName}\``).join(", ");
  const placeholders = fillable.map(() => "?").join(", ");
  const values = fillable.map((column) => valueForColumn(table, column));
  await pool.query(`INSERT INTO \`${table}\` (${names}) VALUES (${placeholders})`, values);
  return true;
}

async function repairPlanLineage() {
  let repaired = 0;
  const [replans] = await pool.query<ReplanRow[]>(
    `SELECT id,
            project_id AS projectId,
            plan_id AS planId,
            base_plan_version_id AS basePlanVersionId,
            candidate_plan_content_hash AS candidatePlanContentHash
       FROM agent_run_replans`
  );

  for (const replan of replans) {
    const [baseRows] = await pool.query<PlanVersionRow[]>(
      `SELECT id, project_id AS projectId, plan_id AS planId, content_hash AS contentHash
         FROM research_plan_versions
        WHERE project_id = ? AND plan_id = ? AND id = ?
        LIMIT 1`,
      [replan.projectId, replan.planId, replan.basePlanVersionId]
    );
    const base = baseRows[0];
    if (!base) continue;

    const [baseUpdate] = await pool.query<ResultSetHeader>(
      `UPDATE agent_run_replans
          SET base_plan_content_hash = ?
        WHERE id = ? AND base_plan_content_hash <> ?`,
      [base.contentHash, replan.id, base.contentHash]
    );
    repaired += baseUpdate.affectedRows;

    const [candidateRows] = await pool.query<PlanVersionRow[]>(
      `SELECT id, project_id AS projectId, plan_id AS planId, content_hash AS contentHash
         FROM research_plan_versions
        WHERE project_id = ? AND plan_id = ? AND content_hash = ?
        LIMIT 1`,
      [replan.projectId, replan.planId, replan.candidatePlanContentHash]
    );
    let candidateId = candidateRows[0]?.id;
    if (!candidateId) {
      const [versionRows] = await pool.query<Array<RowDataPacket & { nextVersion: number }>>(
        "SELECT COALESCE(MAX(version_no), 0) + 1 AS nextVersion FROM research_plan_versions WHERE plan_id = ?",
        [replan.planId]
      );
      const versionNo = Number(versionRows[0]?.nextVersion ?? 2);
      const publicId = demoUuid(`research_plan_versions:candidate:${replan.id}:${replan.candidatePlanContentHash}`);
      const requestKey = hash(`research_plan_versions:candidate:request:${replan.id}`);
      const requestHash = hash(`research_plan_versions:candidate:payload:${replan.id}`);
      const [inserted] = await pool.query<ResultSetHeader>(
        `INSERT INTO research_plan_versions (
           public_id, project_id, plan_id, version_no, parent_version_id, status, schema_version,
           content_hash, plan_json, topological_order, model_alias, model_mode, prompt_version,
           schema_contract_version, request_key, request_hash, change_summary, created_by
         )
         SELECT ?, project_id, plan_id, ?, id, 'draft', schema_version,
                ?, plan_json, topological_order, model_alias, model_mode, prompt_version,
                schema_contract_version, ?, ?, ?, created_by
           FROM research_plan_versions
          WHERE id = ?`,
        [
          publicId,
          versionNo,
          replan.candidatePlanContentHash,
          requestKey,
          requestHash,
          "本地演示：按约束生成的候选研究计划版本。",
          base.id
        ]
      );
      candidateId = inserted.insertId;
      repaired += inserted.affectedRows;
    }
    const [candidateUpdate] = await pool.query<ResultSetHeader>(
      `UPDATE agent_run_replans
          SET candidate_plan_version_id = ?
        WHERE id = ? AND candidate_plan_version_id <> ?`,
      [candidateId, replan.id, candidateId]
    );
    repaired += candidateUpdate.affectedRows;
  }

  const [packetUpdate] = await pool.query<ResultSetHeader>(
    `UPDATE research_context_packets AS packet
       JOIN research_plan_versions AS version
         ON version.project_id = packet.project_id
        AND version.plan_id = packet.plan_id
        AND version.id = packet.plan_version_id
        SET packet.plan_content_hash = version.content_hash
      WHERE packet.plan_content_hash <> version.content_hash`
  );
  repaired += packetUpdate.affectedRows;
  return repaired;
}

async function ensureJudgeCall(pair: JudgePairRow, kind: "judge_ab" | "judge_ba") {
  const [existing] = await pool.query<ModelCallRow[]>(
    `SELECT id
       FROM research_eval_model_calls
      WHERE project_id = ? AND eval_run_id = ? AND run_case_id = ? AND call_kind = ? AND call_no = 1
      LIMIT 1`,
    [pair.projectId, pair.evalRunId, pair.runCaseId, kind]
  );
  if (existing[0]) return { id: existing[0].id, inserted: 0 };

  const orderHash = hash(`research_eval_model_calls:${pair.id}:${kind}:order`);
  const [inserted] = await pool.query<ResultSetHeader>(
    `INSERT INTO research_eval_model_calls (
       public_id, project_id, eval_run_id, run_case_id, call_kind, call_no, status,
       model_alias, model_version, provider_alias, prompt_version, schema_version,
       input_hash, order_hash, rubric_hash
     )
     SELECT ?, project_id, eval_run_id, run_case_id, ?, 1, 'pending',
            model_alias, model_version, provider_alias, prompt_version, schema_version,
            ?, ?, ?
       FROM research_eval_model_calls
      WHERE id = ?`,
    [
      demoUuid(`research_eval_model_calls:${pair.id}:${kind}`),
      kind,
      hash(`research_eval_model_calls:${pair.id}:${kind}:input`),
      orderHash,
      pair.rubricHash,
      pair.candidateCallId
    ]
  );
  return { id: inserted.insertId, inserted: inserted.affectedRows };
}

async function repairEvaluationLineage() {
  let repaired = 0;
  const [pairs] = await pool.query<JudgePairRow[]>(
    `SELECT id,
            project_id AS projectId,
            eval_run_id AS evalRunId,
            run_case_id AS runCaseId,
            candidate_call_id AS candidateCallId,
            rubric_hash AS rubricHash
       FROM research_eval_judge_pairs`
  );
  for (const pair of pairs) {
    const judgeAb = await ensureJudgeCall(pair, "judge_ab");
    const judgeBa = await ensureJudgeCall(pair, "judge_ba");
    repaired += judgeAb.inserted + judgeBa.inserted;
    const [updated] = await pool.query<ResultSetHeader>(
      `UPDATE research_eval_judge_pairs
          SET judge_ab_call_id = ?, judge_ba_call_id = ?
        WHERE id = ? AND (judge_ab_call_id <> ? OR judge_ba_call_id <> ?)`,
      [judgeAb.id, judgeBa.id, pair.id, judgeAb.id, judgeBa.id]
    );
    repaired += updated.affectedRows;
  }
  return repaired;
}

async function repairWordLineage() {
  const [jobs] = await pool.query<ResultSetHeader>(
    `UPDATE research_word_jobs AS job
       JOIN manuscript_revisions AS revision
         ON revision.project_id = job.project_id
        AND revision.manuscript_id = job.manuscript_id
        AND revision.id = job.revision_id
        SET job.revision_content_hash = revision.content_hash
      WHERE job.revision_content_hash <> revision.content_hash`
  );
  const [versions] = await pool.query<ResultSetHeader>(
    `UPDATE research_word_artifact_versions AS artifact_version
       JOIN manuscript_revisions AS revision
         ON revision.project_id = artifact_version.project_id
        AND revision.manuscript_id = artifact_version.manuscript_id
        AND revision.id = artifact_version.revision_id
        SET artifact_version.revision_content_hash = revision.content_hash
      WHERE artifact_version.revision_content_hash <> revision.content_hash`
  );
  return jobs.affectedRows + versions.affectedRows;
}

async function repairCompositeLineage() {
  return (await repairPlanLineage())
    + (await repairEvaluationLineage())
    + (await repairWordLineage());
}

async function main() {
  assertLocalOnly();
  const [dbRows] = await pool.query("SELECT DATABASE() AS dbName");
  const dbName = String((dbRows as Array<{ dbName: string }>)[0]?.dbName ?? "");
  if (!dbName) throw new Error("无法识别当前数据库。");

  // Keep rules, counters and correction lineage valid instead of generic JSON placeholders.
  await seedMetadataQualityDemo();
  await seedGraphUpdateDemo();

  const [tableRows] = await pool.query(
    "SELECT TABLE_NAME AS tableName FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
    [dbName]
  );

  await pool.query("SET FOREIGN_KEY_CHECKS=0");
  await setSessionVariable("SET SESSION check_constraint_checks=OFF");

  const filled: string[] = [];
  for (const { tableName: table } of tableRows as TableRow[]) {
    const [columnRows] = await pool.query(
      "SELECT COLUMN_NAME AS columnName, DATA_TYPE AS dataType, COLUMN_TYPE AS columnType, IS_NULLABLE AS isNullable, COLUMN_DEFAULT AS columnDefault, EXTRA AS extraInfo, CHARACTER_MAXIMUM_LENGTH AS characterMaximumLength FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
      [dbName, table]
    );
    if (await fillEmptyTable(table, columnRows as ColumnRow[])) filled.push(table);
  }

  const repairedRelations = await repairCompositeLineage();

  await setSessionVariable("SET SESSION check_constraint_checks=ON");
  await pool.query("SET FOREIGN_KEY_CHECKS=1");

  const empty: string[] = [];
  for (const { tableName: table } of tableRows as TableRow[]) {
    if (table.startsWith("__")) continue;
    if (await tableCount(table) === 0) empty.push(table);
  }

  console.log(JSON.stringify({
    ok: empty.length === 0,
    filledTables: filled.length,
    repairedRelations,
    emptyTables: empty
  }, null, 2));
  await pool.end();
  if (empty.length) process.exitCode = 1;
}

main().catch(async (error) => {
  try {
    await setSessionVariable("SET SESSION check_constraint_checks=ON");
    await pool.query("SET FOREIGN_KEY_CHECKS=1");
  } catch {
    // ignore
  }
  console.error(error);
  process.exit(1);
});
