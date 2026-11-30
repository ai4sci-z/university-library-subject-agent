import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

const appUrl = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const migrationUrl = "mysql://root:test_root_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === appUrl && process.env.MIGRATION_DATABASE_URL === migrationUrl;

test("运行账号仅保留 DML，DDL 与 trigger 只能由迁移账号执行", { skip: !enabled }, async () => {
  const root = await mysql.createConnection(migrationUrl);
  let app: Awaited<ReturnType<typeof mysql.createConnection>> | undefined;
  const initSql = await readFile(
    fileURLToPath(new URL("../../deploy/mysql-init/10-runtime-least-privilege.sql", import.meta.url)),
    "utf8"
  );
  try {
    await root.query("DROP TABLE IF EXISTS runtime_privilege_probe");
    await root.query("CREATE TABLE runtime_privilege_probe (id int PRIMARY KEY, value varchar(32) NOT NULL)");
    for (const statement of initSql.replaceAll("`subject_agent`", "`subject_agent_test`")
      .split(";").map((part) => part.replace(/^--.*$/gm, "").trim()).filter(Boolean)) {
      await root.query(statement);
    }
    app = await mysql.createConnection(appUrl);

    await app.query("INSERT INTO runtime_privilege_probe (id, value) VALUES (1, 'created')");
    await app.query("UPDATE runtime_privilege_probe SET value='updated' WHERE id=1");
    const [rows] = await app.query<mysql.RowDataPacket[]>("SELECT value FROM runtime_privilege_probe WHERE id=1");
    assert.equal(rows[0]?.value, "updated");
    await app.query("DELETE FROM runtime_privilege_probe WHERE id=1");

    for (const statement of [
      "CREATE TABLE runtime_privilege_forbidden (id int)",
      "ALTER TABLE runtime_privilege_probe ADD COLUMN forbidden int",
      "DROP TABLE runtime_privilege_probe",
      "CREATE TRIGGER runtime_privilege_forbidden_trg BEFORE INSERT ON runtime_privilege_probe FOR EACH ROW SET NEW.value = NEW.value"
    ]) {
      await assert.rejects(app.query(statement), /denied|command denied|privilege/i, statement);
    }

    await root.query("CREATE TRIGGER runtime_privilege_root_trg BEFORE INSERT ON runtime_privilege_probe FOR EACH ROW SET NEW.value = NEW.value");
    await root.query("DROP TRIGGER runtime_privilege_root_trg");
  } finally {
    // 其他历史集成夹具仍会用 app 账号模拟 DDL 故障；恢复测试库原授权，生产不执行此分支。
    await root.query("GRANT ALL PRIVILEGES ON `subject_agent_test`.* TO 'subject_agent'@'%'");
    await root.query("DROP TRIGGER IF EXISTS runtime_privilege_forbidden_trg");
    await root.query("DROP TABLE IF EXISTS runtime_privilege_forbidden");
    await root.query("DROP TABLE IF EXISTS runtime_privilege_probe");
    if (app) await app.end();
    await root.end();
  }
});
