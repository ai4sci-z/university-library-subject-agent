import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";

const databaseUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
const migrationsFolder = process.env.MIGRATIONS_FOLDER ?? "/app/backend/drizzle";

if (!databaseUrl) {
  throw new Error("MIGRATION_DATABASE_URL or DATABASE_URL is required");
}

const pool = mysql.createPool(databaseUrl);

try {
  await migrate(drizzle(pool), { migrationsFolder });
  console.log(`Database migrations applied from ${migrationsFolder}`);
} finally {
  await pool.end();
}
