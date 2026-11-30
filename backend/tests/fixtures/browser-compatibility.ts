import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import * as schema from "../../src/db/schema.js";

export function compatibilityDatabaseAllowed() {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return process.env.BROWSER_COMPATIBILITY_SLOT === "1" && url.protocol === "mysql:"
      && url.hostname === "127.0.0.1" && url.port === "3307" && url.pathname === "/subject_agent_test"
      && url.username === "subject_agent" && !url.search && !url.hash;
  } catch { return false; }
}

export async function compatibilityFixture() {
  if (!compatibilityDatabaseAllowed()) throw new Error("Dedicated browser compatibility slot required");
  const pool = mysql.createPool({ uri: process.env.DATABASE_URL, timezone: "Z", connectionLimit: 3 });
  const db = drizzle(pool, { schema, mode: "default" });
  const marker = `compat-${randomUUID().slice(0, 12)}`;
  const accounts: Array<{ id: number; username: string; password: string; role: "user" | "admin" }> = [];
  const resources: Array<{ id: number; title: string; year: number; selected: boolean }> = [];
  const catalogs: number[] = [];
  const cleanup = async () => {
    try {
      await db.transaction(async tx => {
        const ids = accounts.map(account => account.id);
        if (ids.length) {
          for (const table of [schema.userResourceAnnotations, schema.resourceFavorites, schema.browseRecords,
            schema.authVerificationTokens, schema.authSecurityEvents, schema.userProfiles, schema.localUsers]) {
            await tx.delete(table).where(inArray(table.userId, ids));
          }
          await tx.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids));
          await tx.delete(schema.users).where(inArray(schema.users.id, ids));
        }
        if (resources.length) await tx.delete(schema.resources).where(inArray(schema.resources.id, resources.map(row => row.id)));
        if (catalogs.length) await tx.delete(schema.subjectDatabases).where(inArray(schema.subjectDatabases.id, catalogs));
      });
    } finally { await pool.end(); }
  };
  try {
    await db.transaction(async tx => {
      for (const role of ["user", "admin"] as const) {
        const username = `${marker}-${role}`, password = randomBytes(24).toString("base64url");
        const salt = randomBytes(16).toString("hex"), email = `${username}@example.invalid`;
        const [row] = await tx.insert(schema.users).values({ name: `Compatibility ${role}`, role, email });
        const id = Number(row.insertId);
        await tx.insert(schema.localUsers).values({ userId: id, username, displayName: `Compatibility ${role}`,
          email, role, status: "active", sessionVersion: 1, emailVerifiedAt: new Date(),
          passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}` });
        accounts.push({ id, username, password, role });
      }
      for (let index = 0; index < 26; index++) {
        const title = `${marker} 学术资源 ${index}, "中文"`, year = 2000 + index;
        const [row] = await tx.insert(schema.resources).values({ title, subject: index === 23 ? "理学" : "工学",
          resourceType: index === 22 ? "news" : "paper", status: index >= 24 ? "draft" : "published",
          author: "Author, A\nAuthor B", sourceName: "Synthetic compatibility fixture", description: "兼容性测试资源",
          publicationYear: year, createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, index)) });
        resources.push({ id: Number(row.insertId), title, year, selected: index < 22 });
      }
      for (let index = 0; index < 2; index++) {
        const [row] = await tx.insert(schema.subjectDatabases).values({ name: `${marker} 数据库 ${index}`,
          subject: "工学", databaseType: "database", status: "published", publisher: "Synthetic fixture",
          latestIssuePublishedAt: new Date(Date.UTC(2020 + index, 0, 1)) });
        catalogs.push(Number(row.insertId));
      }
    });
    return { marker, accounts, resources, cleanup,
      notes: async (userId: number) => db.select().from(schema.userResourceAnnotations).where(eq(schema.userResourceAnnotations.userId, userId)),
      audits: async (userId: number) => db.select().from(schema.auditLogs).where(eq(schema.auditLogs.actorId, userId)) };
  } catch (error) { await cleanup(); throw error; }
}
