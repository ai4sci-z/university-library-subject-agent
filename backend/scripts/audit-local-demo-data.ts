import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { pool } from "../src/db/client.js";
import { env } from "../src/env.js";

type BaseTableRow = RowDataPacket & { tableName: string };
type ColumnRow = RowDataPacket & {
  tableName: string;
  columnName: string;
  dataType: string;
  isNullable: "YES" | "NO";
  extraInfo: string;
};
type ForeignKeyColumnRow = RowDataPacket & {
  constraintName: string;
  tableName: string;
  columnName: string;
  referencedTableName: string;
  referencedColumnName: string;
  ordinalPosition: number;
};
type CountRow = RowDataPacket & { value: number | string };
type DatabaseRow = RowDataPacket & { databaseName: string | null };
type AccountRow = RowDataPacket & {
  username: string;
  localRole: string;
  userRole: string | null;
  status: string;
  userId: number;
  linkedUserId: number | null;
};

type Failure = {
  category: "empty_table" | "account" | "scale" | "required_field" | "orphan";
  target: string;
  expected: string;
  actual: string | number;
};

type ForeignKeyDefinition = {
  name: string;
  childTable: string;
  parentTable: string;
  columns: Array<{ child: string; parent: string }>;
};

const SCALE_THRESHOLDS: Record<string, number> = {
  users: 10_000,
  local_users: 10_000,
  user_profiles: 10_000,
  resources: 5_000,
  experts: 1_000,
  events: 2_000,
  frontier_news: 5_000,
  resource_favorites: 20_000,
  browse_records: 50_000,
  notifications: 15_000,
  chat_messages: 20_000,
  llm_call_logs: 5_000,
  user_reviews: 800,
  user_publications: 2_000,
  feedbacks: 800,
  registrations: 2_500,
  journal_reviews: 600,
  resource_reports: 400,
  expert_applications: 300,
  audit_logs: 4_000,
  knowledge_documents: 400,
  knowledge_chunks: 4_000
};

const EXPECTED_ACCOUNTS = {
  user: "user",
  expert: "expert",
  admin: "admin"
} as const;

// The initial business schema intentionally used application-level relations.
// Keep these checks until those relations are represented by physical constraints.
const LOGICAL_FOREIGN_KEYS: ForeignKeyDefinition[] = [
  relation("local_users_user", "local_users", "user_id", "users", "id"),
  relation("user_profiles_user", "user_profiles", "user_id", "users", "id"),
  relation("user_publications_user", "user_publications", "user_id", "users", "id"),
  relation("user_publications_resource", "user_publications", "published_resource_id", "resources", "id"),
  relation("resource_reports_resource", "resource_reports", "resource_id", "resources", "id"),
  relation("resource_reports_reporter", "resource_reports", "reporter_id", "users", "id"),
  relation("resource_favorites_user", "resource_favorites", "user_id", "users", "id"),
  relation("resource_favorites_resource", "resource_favorites", "resource_id", "resources", "id"),
  relation("experts_user", "experts", "user_id", "users", "id"),
  relation("expert_applications_user", "expert_applications", "user_id", "users", "id"),
  relation("expert_applications_reviewer", "expert_applications", "reviewed_by", "users", "id"),
  relation("registrations_event", "registrations", "event_id", "events", "id"),
  relation("registrations_user", "registrations", "user_id", "users", "id"),
  relation("journal_reviews_database", "journal_reviews", "database_id", "subject_databases", "id"),
  relation("journal_reviews_user", "journal_reviews", "user_id", "users", "id"),
  relation("user_reviews_user", "user_reviews", "user_id", "users", "id"),
  relation("review_likes_review", "review_likes", "review_id", "user_reviews", "id"),
  relation("review_likes_user", "review_likes", "user_id", "users", "id"),
  relation("chat_messages_user", "chat_messages", "user_id", "users", "id"),
  relation("llm_call_logs_user", "llm_call_logs", "user_id", "users", "id"),
  relation("browse_records_user", "browse_records", "user_id", "users", "id"),
  relation("notifications_user", "notifications", "user_id", "users", "id"),
  relation("feedbacks_user", "feedbacks", "user_id", "users", "id"),
  relation("knowledge_chunks_document", "knowledge_chunks", "document_id", "knowledge_documents", "id")
];

const TEXT_TYPES = new Set(["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set"]);

function relation(
  name: string,
  childTable: string,
  childColumn: string,
  parentTable: string,
  parentColumn: string
): ForeignKeyDefinition {
  return { name, childTable, parentTable, columns: [{ child: childColumn, parent: parentColumn }] };
}

function quoteIdentifier(value: string) {
  return `\`${value.replaceAll("`", "``")}\``;
}

function assertNonProduction() {
  if (env.NODE_ENV === "production") {
    throw new Error("本地演示数据审计拒绝在 NODE_ENV=production 时运行。");
  }
}

async function scalarCount(connection: PoolConnection, statement: string, values: unknown[] = []) {
  const [rows] = await connection.query<CountRow[]>(statement, values);
  return Number(rows[0]?.value ?? 0);
}

async function readTables(connection: PoolConnection, databaseName: string) {
  const [rows] = await connection.query<BaseTableRow[]>(
    `SELECT TABLE_NAME AS tableName
       FROM information_schema.tables
      WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
      ORDER BY TABLE_NAME`,
    [databaseName]
  );
  return rows.map((row) => row.tableName);
}

async function readColumns(connection: PoolConnection, databaseName: string) {
  const [rows] = await connection.query<ColumnRow[]>(
    `SELECT TABLE_NAME AS tableName,
            COLUMN_NAME AS columnName,
            DATA_TYPE AS dataType,
            IS_NULLABLE AS isNullable,
            EXTRA AS extraInfo
       FROM information_schema.columns
      WHERE TABLE_SCHEMA = ?
      ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [databaseName]
  );
  return rows;
}

async function readPhysicalForeignKeys(connection: PoolConnection, databaseName: string) {
  const [rows] = await connection.query<ForeignKeyColumnRow[]>(
    `SELECT CONSTRAINT_NAME AS constraintName,
            TABLE_NAME AS tableName,
            COLUMN_NAME AS columnName,
            REFERENCED_TABLE_NAME AS referencedTableName,
            REFERENCED_COLUMN_NAME AS referencedColumnName,
            ORDINAL_POSITION AS ordinalPosition
       FROM information_schema.key_column_usage
      WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
    [databaseName]
  );

  const grouped = new Map<string, ForeignKeyDefinition>();
  for (const row of rows) {
    const key = `${row.tableName}:${row.constraintName}`;
    const current = grouped.get(key) ?? {
      name: row.constraintName,
      childTable: row.tableName,
      parentTable: row.referencedTableName,
      columns: []
    };
    current.columns.push({ child: row.columnName, parent: row.referencedColumnName });
    grouped.set(key, current);
  }
  return [...grouped.values()];
}

async function auditRequiredFields(
  connection: PoolConnection,
  tables: string[],
  columns: ColumnRow[],
  failures: Failure[]
) {
  const columnsByTable = new Map<string, ColumnRow[]>();
  for (const column of columns) {
    const current = columnsByTable.get(column.tableName) ?? [];
    current.push(column);
    columnsByTable.set(column.tableName, current);
  }

  for (const table of tables) {
    const requiredColumns = (columnsByTable.get(table) ?? []).filter(
      (column) => column.isNullable === "NO" && !column.extraInfo.toLowerCase().includes("generated")
    );
    if (!requiredColumns.length) continue;

    const expressions: string[] = [];
    for (const [index, column] of requiredColumns.entries()) {
      const identifier = quoteIdentifier(column.columnName);
      expressions.push(`SUM(${identifier} IS NULL) AS ${quoteIdentifier(`null_${index}`)}`);
      if (TEXT_TYPES.has(column.dataType)) {
        expressions.push(`SUM(TRIM(${identifier}) = '') AS ${quoteIdentifier(`empty_${index}`)}`);
      }
    }

    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT ${expressions.join(", ")} FROM ${quoteIdentifier(table)}`
    );
    const counts = rows[0] ?? {};
    for (const [index, column] of requiredColumns.entries()) {
      const nullCount = Number(counts[`null_${index}`] ?? 0);
      if (nullCount > 0) {
        failures.push({
          category: "required_field",
          target: `${table}.${column.columnName}`,
          expected: "必填字段 NULL 数量为 0",
          actual: nullCount
        });
      }
      if (TEXT_TYPES.has(column.dataType)) {
        const emptyCount = Number(counts[`empty_${index}`] ?? 0);
        if (emptyCount > 0) {
          failures.push({
            category: "required_field",
            target: `${table}.${column.columnName}`,
            expected: "必填文本空串数量为 0",
            actual: emptyCount
          });
        }
      }
    }
  }
}

function relationSignature(definition: ForeignKeyDefinition) {
  return [
    definition.childTable,
    definition.parentTable,
    definition.columns.map((column) => `${column.child}:${column.parent}`).sort().join(",")
  ].join("|");
}

async function auditForeignKey(
  connection: PoolConnection,
  definition: ForeignKeyDefinition,
  failures: Failure[]
) {
  const childAlias = "child";
  const parentAlias = "parent";
  const join = definition.columns
    .map(({ child, parent }) => `${childAlias}.${quoteIdentifier(child)} = ${parentAlias}.${quoteIdentifier(parent)}`)
    .join(" AND ");
  const populatedChildKey = definition.columns
    .map(({ child }) => `${childAlias}.${quoteIdentifier(child)} IS NOT NULL`)
    .join(" AND ");
  const missingParent = `${parentAlias}.${quoteIdentifier(definition.columns[0].parent)} IS NULL`;
  const count = await scalarCount(
    connection,
    `SELECT COUNT(*) AS value
       FROM ${quoteIdentifier(definition.childTable)} AS ${childAlias}
       LEFT JOIN ${quoteIdentifier(definition.parentTable)} AS ${parentAlias} ON ${join}
      WHERE ${populatedChildKey} AND ${missingParent}`
  );
  if (count > 0) {
    failures.push({
      category: "orphan",
      target: `${definition.childTable}.${definition.columns.map((column) => column.child).join("+")} -> ${definition.parentTable}`,
      expected: `孤儿记录为 0（${definition.name}）`,
      actual: count
    });
  }
}

async function auditAccounts(connection: PoolConnection, failures: Failure[]) {
  for (const [username, expectedRole] of Object.entries(EXPECTED_ACCOUNTS)) {
    const [rows] = await connection.query<AccountRow[]>(
      `SELECT local.username,
              local.role AS localRole,
              linked.role AS userRole,
              local.status,
              local.user_id AS userId,
              linked.id AS linkedUserId
         FROM local_users AS local
         LEFT JOIN users AS linked ON linked.id = local.user_id
        WHERE local.username = ?`,
      [username]
    );
    if (rows.length !== 1) {
      failures.push({
        category: "account",
        target: username,
        expected: `恰好 1 个 ${expectedRole} 账号`,
        actual: rows.length
      });
      continue;
    }
    const account = rows[0];
    if (account.localRole !== expectedRole || account.userRole !== expectedRole) {
      failures.push({
        category: "account",
        target: username,
        expected: `local_users/users 角色均为 ${expectedRole}`,
        actual: `${account.localRole}/${account.userRole ?? "missing"}`
      });
    }
    if (account.linkedUserId === null || Number(account.linkedUserId) !== Number(account.userId)) {
      failures.push({
        category: "account",
        target: username,
        expected: "关联 users 记录存在且 ID 一致",
        actual: account.linkedUserId === null ? "missing" : account.linkedUserId
      });
    }
    if (account.status !== "active") {
      failures.push({
        category: "account",
        target: username,
        expected: "账号状态为 active",
        actual: account.status
      });
    }
  }
}

async function runAudit() {
  assertNonProduction();
  const connection = await pool.getConnection();
  try {
    await connection.query("SET TRANSACTION READ ONLY");
    await connection.beginTransaction();

    const [databaseRows] = await connection.query<DatabaseRow[]>("SELECT DATABASE() AS databaseName");
    const databaseName = databaseRows[0]?.databaseName;
    if (!databaseName) throw new Error("无法识别当前 MySQL schema。");

    const tables = await readTables(connection, databaseName);
    if (!tables.length) throw new Error(`schema ${databaseName} 不包含 BASE TABLE。`);

    const columns = await readColumns(connection, databaseName);
    const tableSet = new Set(tables);
    const rowCounts: Record<string, number> = {};
    const failures: Failure[] = [];

    for (const table of tables) {
      const count = await scalarCount(connection, `SELECT COUNT(*) AS value FROM ${quoteIdentifier(table)}`);
      rowCounts[table] = count;
      if (count === 0) {
        failures.push({ category: "empty_table", target: table, expected: "行数大于 0", actual: count });
      }
    }

    for (const [table, minimum] of Object.entries(SCALE_THRESHOLDS)) {
      if (!tableSet.has(table)) {
        failures.push({ category: "scale", target: table, expected: `表存在且行数 >= ${minimum}`, actual: "missing" });
      } else if (rowCounts[table] < minimum) {
        failures.push({ category: "scale", target: table, expected: `行数 >= ${minimum}`, actual: rowCounts[table] });
      }
    }

    await auditAccounts(connection, failures);
    await auditRequiredFields(connection, tables, columns, failures);

    const physicalForeignKeys = await readPhysicalForeignKeys(connection, databaseName);
    const physicalSignatures = new Set(physicalForeignKeys.map(relationSignature));
    const logicalForeignKeys = LOGICAL_FOREIGN_KEYS.filter(
      (definition) => tableSet.has(definition.childTable)
        && tableSet.has(definition.parentTable)
        && !physicalSignatures.has(relationSignature(definition))
    );
    for (const definition of [...physicalForeignKeys, ...logicalForeignKeys]) {
      await auditForeignKey(connection, definition, failures);
    }

    const result = {
      ok: failures.length === 0,
      mode: "read-only",
      database: databaseName,
      auditedAt: new Date().toISOString(),
      summary: {
        baseTables: tables.length,
        emptyTables: failures.filter((failure) => failure.category === "empty_table").length,
        accountsChecked: Object.keys(EXPECTED_ACCOUNTS).length,
        scaleThresholds: Object.keys(SCALE_THRESHOLDS).length,
        requiredColumns: columns.filter((column) => column.isNullable === "NO").length,
        physicalForeignKeys: physicalForeignKeys.length,
        logicalForeignKeys: logicalForeignKeys.length,
        failures: failures.length
      },
      rowCounts,
      failures
    };
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    await connection.rollback().catch(() => undefined);
    connection.release();
  }
}

runAudit()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
