import { pathToFileURL } from "node:url";
import { count, eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { metadataImportBatches, users } from "../src/db/schema.js";
import { env } from "../src/env.js";
import { DEFAULT_QUALITY_RULES } from "../src/lib/metadata-import-quality.js";
import { applyMetadataImport, createMetadataImport } from "../src/lib/metadata-import-store.js";

export async function seedMetadataQualityDemo() {
  const database = new URL(env.DATABASE_URL);
  if (env.NODE_ENV === "production" || !["127.0.0.1", "localhost"].includes(database.hostname)
    || !["/subject_agent", "/subject_agent_test"].includes(database.pathname)) {
    throw new Error("元数据演示仅允许本地开发或隔离测试库");
  }
  const [existing] = await db.select({ value: count() }).from(metadataImportBatches);
  if (existing?.value) return { createdBatches: 0, reason: "existing_batches_preserved" };
  const [admin] = await db.select().from(users).where(eq(users.role, "admin")).limit(1);
  if (!admin) throw new Error("请先创建本地管理员账号");
  const context = { user: { id: admin.id, name: admin.name, role: "admin" as const }, authMethod: "local" as const };
  let createdBatches = 0;
  for (const subject of ["工学", "理学", "医学", "文学"]) {
    const sourceName = `本地演示 ${subject}期刊目录`;
    const rules = { ...DEFAULT_QUALITY_RULES, requiredFields: ["name", "subject", "publisher"] as typeof DEFAULT_QUALITY_RULES.requiredFields, allowedSubjects: [subject] };
    const header = "name,subject,publisher,issn,official_url,metadata_source_name,metadata_source_url";
    const invalid = await createMetadataImport({ sourceName, rules,
      csv: `${header}\n本地演示${subject}期刊,${subject},,1234-5678,https://example.edu/journals,演示目录,https://example.edu/catalog` }, context);
    createdBatches++;
    const corrected = await createMetadataImport({ sourceName, rules, parentBatchId: invalid.id,
      csv: `${header}\n本地演示${subject}期刊,${subject},本地演示出版社,1234-5679,https://example.edu/journals,演示目录,https://example.edu/catalog` }, context);
    createdBatches++;
    if (subject === "工学" || subject === "理学") await applyMetadataImport(corrected.id, context);
  }
  return { createdBatches, reason: "local_demo_only" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedMetadataQualityDemo().then((result) => console.log(JSON.stringify(result)))
    .catch(() => { console.error("元数据演示初始化失败，请检查本地迁移和管理员账号"); process.exitCode = 1; })
    .finally(() => pool.end());
}
