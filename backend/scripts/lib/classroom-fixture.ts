import { createHash, randomBytes, randomUUID, scrypt } from "node:crypto";
import { promisify } from "node:util";
import type { MySql2Database } from "drizzle-orm/mysql2";
import type * as Schema from "../../src/db/schema.js";

export const CLASSROOM_TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";

type Annotation = { id?: number; userId: number; resourceId: number; content: string };
type CleanupResult = { remainingAccounts: number; remainingResources: number; remainingAnnotations: number };
type DatabaseContext = {
  db: MySql2Database<typeof Schema>;
  schema: typeof Schema;
  orm: typeof import("drizzle-orm");
};

export type ClassroomFixture = {
  marker: string;
  accounts: Array<{ id: number; username: string; password: string }>;
  resourceId: number;
  resourceIds: number[];
  query: string;
  subject: string;
  resourceCount: number;
  filteredResourceCount: number;
  verifyAnnotations(expected: Annotation[]): Promise<{ expected: number; actual: number; matched: boolean }>;
  cleanup(): Promise<CleanupResult>;
};

const scryptAsync = promisify(scrypt);
const CLEANUP_FAILURE = "Classroom fixture cleanup failed";

function assertTestDatabase() {
  if (process.env.DATABASE_URL !== CLASSROOM_TEST_DATABASE_URL) {
    throw new Error("Classroom fixtures require the exact isolated test database on 127.0.0.1:3307");
  }
}

async function withDatabase<T>(operation: (context: DatabaseContext) => Promise<T>, transactional = false): Promise<T> {
  assertTestDatabase();
  // The application client imports env.ts and reads .env. This connection is independent of both.
  const mysql = (await import("mysql2/promise")).default;
  const { drizzle } = await import("drizzle-orm/mysql2");
  const schema = await import("../../src/db/schema.js");
  const orm = await import("drizzle-orm");
  assertTestDatabase();
  const connection = await mysql.createConnection({
    uri: CLASSROOM_TEST_DATABASE_URL,
    timezone: "Z",
    connectTimeout: 10_000,
    multipleStatements: false
  });
  let transactionStarted = false;
  let failed = false;
  let failure: unknown;
  try {
    assertTestDatabase();
    if (transactional) {
      await connection.beginTransaction();
      transactionStarted = true;
    }
    const result = await operation({ db: drizzle(connection, { schema, mode: "default" }), schema, orm });
    if (transactionStarted) await connection.commit();
    return result;
  } catch (error) {
    failed = true;
    failure = error;
    if (transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        failure = new AggregateError([error, rollbackError], "Classroom fixture transaction failed", { cause: error });
        connection.destroy();
      }
    }
    throw failure;
  } finally {
    try {
      await connection.end();
    } catch (closeError) {
      connection.destroy();
      if (failed) {
        throw new AggregateError([failure, closeError], "Classroom fixture database operation failed", { cause: failure });
      }
      throw new Error("Classroom fixture database close failed", { cause: closeError });
    }
  }
}

export async function createClassroomFixture(options: { sessions: number; resourceCount: number }): Promise<ClassroomFixture> {
  assertTestDatabase();
  if (!options || !Number.isInteger(options.sessions) || options.sessions < 2 || options.sessions > 100) {
    throw new Error("Classroom fixture sessions must be an integer from 2 to 100");
  }
  if (!Number.isInteger(options.resourceCount) || options.resourceCount < 100 || options.resourceCount > 10_000) {
    throw new Error("Classroom fixture resourceCount must be an integer from 100 to 10000");
  }
  const { sessions, resourceCount } = options;
  const marker = `sw13-${randomUUID()}`;
  const subjects = ["\u5de5\u5b66", "\u7406\u5b66", "\u533b\u5b66"];
  const subject = subjects[0]!;
  const accounts: ClassroomFixture["accounts"] = [];
  // Keep ownership private: callers may mutate the returned accounts/resourceIds arrays.
  const accountIds: number[] = [];
  const resourceIds: number[] = [];
  const identifierHashes: string[] = [];
  let filteredResourceCount = 0;
  let cleaning: Promise<CleanupResult> | undefined;

  async function performCleanup(): Promise<CleanupResult> {
    return withDatabase(async ({ db, schema, orm: { and, count, inArray, isNull, or, sql } }) => {
      const ownedAnnotations = or(
        accountIds.length ? inArray(schema.userResourceAnnotations.userId, accountIds) : sql`false`,
        resourceIds.length ? inArray(schema.userResourceAnnotations.resourceId, resourceIds) : sql`false`
      );
      await db.delete(schema.userResourceAnnotations).where(ownedAnnotations);
      await db.delete(schema.resourceFavorites).where(or(
        accountIds.length ? inArray(schema.resourceFavorites.userId, accountIds) : sql`false`,
        resourceIds.length ? inArray(schema.resourceFavorites.resourceId, resourceIds) : sql`false`
      ));
      if (accountIds.length) {
        await db.delete(schema.authVerificationTokens).where(inArray(schema.authVerificationTokens.userId, accountIds));
        await db.delete(schema.authSecurityEvents).where(or(
          inArray(schema.authSecurityEvents.userId, accountIds),
          and(isNull(schema.authSecurityEvents.userId), inArray(
            sql`JSON_UNQUOTE(JSON_EXTRACT(${schema.authSecurityEvents.metadata}, '$.identifierHash'))`, identifierHashes
          ))
        ));
        // Search/export audits are scoped by actor, never by shared IP, time range, or marker substring.
        await db.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, accountIds));
        await db.delete(schema.notifications).where(inArray(schema.notifications.userId, accountIds));
        await db.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, accountIds));
        await db.delete(schema.userProfiles).where(inArray(schema.userProfiles.userId, accountIds));
        // local_users owns session_version; deleting it invalidates persisted local login sessions.
        await db.delete(schema.localUsers).where(inArray(schema.localUsers.userId, accountIds));
        await db.delete(schema.users).where(inArray(schema.users.id, accountIds));
      }
      if (resourceIds.length) await db.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));

      const [users] = await db.select({ value: count() }).from(schema.users)
        .where(accountIds.length ? inArray(schema.users.id, accountIds) : sql`false`);
      const [locals] = await db.select({ value: count() }).from(schema.localUsers)
        .where(accountIds.length ? inArray(schema.localUsers.userId, accountIds) : sql`false`);
      const [resources] = await db.select({ value: count() }).from(schema.resources)
        .where(resourceIds.length ? inArray(schema.resources.id, resourceIds) : sql`false`);
      const [annotations] = await db.select({ value: count() }).from(schema.userResourceAnnotations).where(ownedAnnotations);
      const result = {
        remainingAccounts: Number(users!.value) + Number(locals!.value),
        remainingResources: Number(resources!.value),
        remainingAnnotations: Number(annotations!.value)
      };
      if (Object.values(result).some((value) => value !== 0)) throw new Error(CLEANUP_FAILURE);
      return result;
    }, true);
  }

  async function cleanup(): Promise<CleanupResult> {
    try {
      assertTestDatabase();
      const pending = cleaning ??= performCleanup();
      try {
        return await pending;
      } finally {
        if (cleaning === pending) cleaning = undefined;
      }
    } catch (error) {
      throw new Error(CLEANUP_FAILURE, { cause: error });
    }
  }

  try {
    // Hash before opening the transaction. Only hashes are persisted; credentials remain in memory.
    const credentials: Array<{ username: string; password: string; passwordHash: string }> = [];
    for (let index = 0; index < sessions; index++) {
      const username = `${marker}-${index + 1}`;
      const password = randomBytes(24).toString("base64url");
      const salt = randomBytes(16).toString("hex");
      const hash = (await scryptAsync(password, salt, 64)) as Buffer;
      credentials.push({ username, password, passwordHash: `${salt}:${hash.toString("hex")}` });
      identifierHashes.push(createHash("sha256").update(username.trim().toLowerCase()).digest("hex"));
    }
    await withDatabase(async ({ db, schema, orm: { asc, eq } }) => {
      for (const credential of credentials) {
        const email = `${credential.username}@example.invalid`;
        const [inserted] = await db.insert(schema.users).values({ name: credential.username, email, role: "user" });
        const id = Number(inserted.insertId);
        accountIds.push(id);
        await db.insert(schema.localUsers).values({
          userId: id, username: credential.username, displayName: credential.username, email,
          passwordHash: credential.passwordHash, role: "user", status: "active",
          emailVerifiedAt: new Date(), mustChangePassword: false
        });
        accounts.push({ id, username: credential.username, password: credential.password });
      }
      for (let offset = 0; offset < resourceCount; offset += 250) {
        const batch = Array.from({ length: Math.min(250, resourceCount - offset) }, (_, index) => {
          const ordinal = offset + index;
          return {
            title: `${marker} paper ${ordinal + 1}`,
            resourceType: "paper" as const,
            subject: subjects[ordinal % subjects.length]!,
            publicationYear: 2020 + (Math.floor(ordinal / subjects.length) % 6),
            description: `${marker} synthetic classroom paper ${ordinal + 1}`,
            author: `${marker} author`,
            sourceName: marker,
            url: `https://example.invalid/${marker}/papers/${ordinal + 1}`,
            status: "published" as const,
            rightsStatus: "official_link_only" as const,
            metadata: { fixtureMarker: marker, synthetic: true }
          };
        });
        await db.insert(schema.resources).values(batch);
      }
      const rows = await db.select({ id: schema.resources.id, subject: schema.resources.subject,
        resourceType: schema.resources.resourceType, status: schema.resources.status })
        .from(schema.resources).where(eq(schema.resources.sourceName, marker)).orderBy(asc(schema.resources.id));
      filteredResourceCount = rows.filter((row) => row.subject === subject
        && row.resourceType === "paper" && row.status === "published").length;
      if (rows.length !== resourceCount || rows[0]?.subject !== subject || filteredResourceCount === 0
        || filteredResourceCount === resourceCount || rows.some((row) => row.resourceType !== "paper" || row.status !== "published")) {
        throw new Error("Classroom fixture resource generation failed");
      }
      resourceIds.push(...rows.map((row) => row.id));
    }, true);
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Classroom fixture creation and cleanup failed", { cause: error });
    }
    throw new Error("Classroom fixture creation failed", { cause: error });
  }

  return {
    marker, accounts: accounts.map((account) => ({ ...account })), resourceId: resourceIds[0]!,
    resourceIds: [...resourceIds], query: marker, subject, resourceCount, filteredResourceCount,
    async verifyAnnotations(expected) {
      assertTestDatabase();
      if (!Array.isArray(expected) || Array.from(expected).some((row) => !row || !Number.isInteger(row.userId)
        || !Number.isInteger(row.resourceId) || typeof row.content !== "string"
        || (row.id !== undefined && (!Number.isSafeInteger(row.id) || row.id <= 0)))) {
        throw new Error("Classroom fixture annotation expectations are invalid");
      }
      const tuple = (row: Annotation) => JSON.stringify([row.userId, row.resourceId, row.content]);
      const expectedRows = expected.map((row) => ({ id: row.id, tuple: tuple(row) }));
      return withDatabase(async ({ db, schema, orm: { inArray } }) => {
        const rows = await db.select({ id: schema.userResourceAnnotations.id, userId: schema.userResourceAnnotations.userId,
          resourceId: schema.userResourceAnnotations.resourceId, content: schema.userResourceAnnotations.content })
          .from(schema.userResourceAnnotations).where(inArray(schema.userResourceAnnotations.userId, accountIds));
        const remaining = new Map(rows.map((row) => [row.id, tuple(row)]));
        let matched = expectedRows.length === rows.length;
        // Match explicit IDs first so tuple-only expectations cannot consume a required row.
        for (const row of expectedRows) {
          if (row.id === undefined) continue;
          if (remaining.get(row.id) !== row.tuple) matched = false;
          else remaining.delete(row.id);
        }
        const expectedTuples = expectedRows.filter((row) => row.id === undefined).map((row) => row.tuple).sort();
        const actualTuples = [...remaining.values()].sort();
        return { expected: expectedRows.length, actual: rows.length,
          matched: matched && expectedTuples.length === actualTuples.length
            && expectedTuples.every((row, index) => row === actualTuples[index]) };
      });
    },
    cleanup
  };
}
