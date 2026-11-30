import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { eq, and } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { subjectDatabases } from "../src/db/schema.js";
import { parseCsv } from "../src/lib/csv-parser.js";
import { buildJournalImportPlan } from "../src/lib/journal-import-plan.js";
export { buildJournalImportPlan, JOURNAL_IMPORT_HEADERS } from "../src/lib/journal-import-plan.js";
export type { JournalImportError, JournalImportRecord } from "../src/lib/journal-import-plan.js";

// 期刊清单导入：npm run journal:import -- <csv文件>
// 以「name + subject」为业务键。更新时保留管理员 status，避免重导入把撤回记录重新发布。

export async function applyJournalImport(rows: Record<string, string>[], database = db) {
  const plan = buildJournalImportPlan(rows);
  let created = 0;
  let updated = 0;
  const errors = [...plan.errors];
  for (const record of plan.records) {
    const { values } = record;
    try {
      const matches = await database.select({ id: subjectDatabases.id, databaseType: subjectDatabases.databaseType })
        .from(subjectDatabases)
        .where(and(eq(subjectDatabases.name, values.name), eq(subjectDatabases.subject, values.subject)))
        .limit(2);
      const existing = matches[0];
      if (matches.length > 1 || (existing && existing.databaseType !== "journal")) {
        errors.push({ line: record.line, fields: ["name", "subject"], message: "业务键重复或被非期刊对象占用，请在管理端核对" });
        continue;
      }
      if (existing) {
        // Never read/write status here: an admin can withdraw the row between SELECT and UPDATE.
        const [result] = await database.update(subjectDatabases).set(values).where(and(
          eq(subjectDatabases.id, existing.id), eq(subjectDatabases.databaseType, "journal"),
          eq(subjectDatabases.name, record.key.name), eq(subjectDatabases.subject, record.key.subject)
        ));
        if (result.affectedRows === 0) {
          errors.push({ line: record.line, fields: ["name", "subject"], message: "记录已变化或删除，请核对后重试" });
          continue;
        }
        updated += 1;
      } else {
        await database.insert(subjectDatabases).values({ ...values, databaseType: "journal", accessType: "subscription", sortOrder: record.line - 1, status: "published" });
        created += 1;
      }
    } catch {
      // Driver errors contain SQL and raw parameters; only a fixed message crosses this boundary.
      errors.push({ line: record.line, fields: [], message: "数据库读取或写入失败，请检查连接及字段约束后重试" });
    }
  }
  return { ok: errors.length === 0, created, updated, invalidRows: plan.invalidRows, failedRows: errors.length - plan.invalidRows, errors };
}

async function main() {
  try {
    const file = resolve(process.argv[2] ?? "samples/journals-template.csv");
    const rows = parseCsv(readFileSync(file, "utf-8"));
    if (rows.length === 0) {
      console.error("CSV 中没有数据行");
      process.exitCode = 1;
      return;
    }
    const result = await applyJournalImport(rows);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("期刊导入失败，请检查文件可读性、CSV 格式及数据库连接；错误详情已隐藏。");
    process.exitCode = 1;
  });
}
