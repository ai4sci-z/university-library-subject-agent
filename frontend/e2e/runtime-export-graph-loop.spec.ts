import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  exportViewports, isDedicatedExportDatabase, openExportDatabase, captureExportPage
} from "./helpers/export-loop.js";

const BASE_URL = EXPORT_BASE_URL;
const API_ORIGIN = EXPORT_API_ORIGIN;

// Opt-in, single writer: never run alongside a graph rebuild or the isolated database runner.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: BASE_URL, trace: "off", video: "off" });

type Role = "admin" | "user";
type Account = { id: number; username: string; password: string; role: Role };
type Procedure = "auth.me" | "runtimeExport.dataDictionary" | "runtimeExport.export";
type ApiReply<T> = {
  status: number;
  data?: T;
  error?: { code: string; message: string };
};
type GraphRow = Record<string, unknown> & {
  source: "graph_nodes" | "graph_edges";
  recordType: "node" | "edge";
  graphVersion: number;
  exportedAt: string;
  nodeKey: string | null;
  sourceNodeKey: string | null;
  targetNodeKey: string | null;
  edgeType: string | null;
};
type GraphPage = {
  schemaVersion: string; scope: string; object: string; format: string;
  graphVersion: number; exportedAt: string; rowCount: number; rows: GraphRow[];
  hasMore: boolean; nextPage: number | null;
  truncated: boolean; columns: string[];
};
type CsvPage = Omit<GraphPage, "rows"> & { csv: string };
type Dictionary = {
  schemaVersion: string; scope: string;
  limits: { maxPageSize: number; maxPage: number; perSourceLimit: number; maxGraphEdgesPerPage: number };
  graphPagination: { order: string; continuation: string[]; termination: string; versionMismatch: string };
  auditPagination: { continuation: string[]; termination: string; missingSnapshot: string };
  objects: Array<{ key: string; sources: string[]; fields: Array<{ name: string }> }>;
};

async function query<T>(page: Page, procedure: Procedure, input?: Record<string, unknown>): Promise<ApiReply<T>> {
  expect(new URL(page.url()).origin).toBe(BASE_URL);
  // Use only the session obtained by submitting the real UI. Credentials stay inside the browser.
  return page.evaluate(async ({ origin, procedure, input }) => {
    const stored = window.sessionStorage.getItem("library-subject-agent-token")
      ?? window.localStorage.getItem("library-subject-agent-token");
    if (!stored) throw new Error("No authenticated UI session");
    const url = new URL(`/trpc/${procedure}`, origin);
    if (input !== undefined) url.searchParams.set("input", JSON.stringify(input));
    const response = await fetch(url, {
      credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${stored}`, "x-local-auth-token": stored }
    });
    const body = await response.json();
    return {
      status: response.status,
      data: body.result?.data,
      error: body.error ? { code: body.error.data?.code, message: body.error.message } : undefined
    };
  }, { origin: API_ORIGIN, procedure, input });
}

function success<T>(reply: ApiReply<T>): T {
  expect(reply.status, reply.error?.message).toBe(200);
  expect(reply.error).toBeUndefined();
  expect(reply.data).toBeDefined();
  return reply.data!;
}

function denied(reply: ApiReply<unknown>, status: number, code: string) {
  expect(reply.status).toBe(status);
  expect(reply.error?.code).toBe(code);
  expect(reply.data, "Rejection must not return a successful empty export").toBeUndefined();
}

function businessRow(row: GraphRow): Record<string, unknown> {
  const { exportedAt: _exportedAt, ...business } = row;
  return business;
}

function graphIdentity(row: GraphRow | Record<string, string>): string {
  return row.recordType === "node"
    ? `node:${row.nodeKey}`
    : `edge:${row.sourceNodeKey}->${row.targetNodeKey}:${row.edgeType}`;
}

async function login(page: Page, account: Account) {
  const destination = account.role === "admin" ? "/admin" : "/resources";
  await page.goto(`/login?role=${account.role}&returnTo=${encodeURIComponent(destination)}`);
  await page.getByLabel("用户名", { exact: true }).fill(account.username);
  await page.getByPlaceholder("输入密码", { exact: true }).fill(account.password);
  await page.locator(".auth-agreement input").check();
  const [response] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname.split("/trpc/")[1]?.split(",").includes("localAuth.login") ?? false),
    page.getByRole("button", { name: "登录", exact: true }).click()
  ]);
  expect(new URL(response.url()).origin).toBe(API_ORIGIN);
  expect(response.status()).toBe(200);
  await expect(page).toHaveURL(destination);
  const current = success(await query<{ id: number; role: Role }>(page, "auth.me"));
  expect(current).toMatchObject({ id: account.id, role: account.role });
  await expect(page.getByRole("heading", { name: account.role === "admin" ? "数据概览" : "学科资源检索", exact: true })).toBeVisible();
}

let databaseClient: Awaited<ReturnType<typeof openExportDatabase>> | undefined;
test.afterAll(async () => { await databaseClient?.pool.end(); });

for (const viewport of exportViewports) {
test(`SW25真实登录图谱JSON/CSV跨页完整导出及版本冲突 ${viewport.width}px`, async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  expect(baseURL).toBe(BASE_URL);
  expect(isDedicatedExportDatabase()).toBe(true);
  databaseClient ??= await openExportDatabase();
  const { db, pool } = databaseClient;
  const { asc, desc, eq, inArray } = await import("drizzle-orm");
  const schema = await import("../../backend/src/db/schema.js");
  const { graphBuilds, graphNodes, graphEdges, users, localUsers } = schema;
  const marker = `e2e-runtime-graph-${randomUUID()}`;
  const privateSentinel = `${marker}-private-not-exportable`;
  const contexts: BrowserContext[] = [];
  const requestOrigins: string[] = [];
  const pageErrors: string[] = [];
  const edgePairs = [[0, 2], [2, 0], [1, 3], [3, 1], [0, 3], [3, 0]] as const;
  let fixture: {
    accounts: Account[]; versions: number[]; nodeKeys: string[]; replacementKey: string;
    originalActive: Array<{ id: number; version: number }>;
  } | undefined;
  const lockConnection = await pool.getConnection();
  let ownsLock = false;

  async function newPage() {
    const context = await browser.newContext({
      baseURL: BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
      viewport, locale: "zh-CN", reducedMotion: "reduce",
      isMobile: viewport.width === 390, hasTouch: viewport.width === 390
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on("request", (request) => requestOrigins.push(new URL(request.url()).origin));
    page.on("pageerror", (error) => pageErrors.push(error.message));
    return page;
  }

  try {
    const [lockRows] = await lockConnection.query("SELECT GET_LOCK('e2e_runtime_export_graph', 0) AS acquired");
    ownsLock = (lockRows as Array<{ acquired: number }>)[0]?.acquired === 1;
    expect(ownsLock, "Another runtime graph E2E owns the isolated active version").toBe(true);

    fixture = await db.transaction(async (tx) => {
      const originalActive = await tx.select({ id: graphBuilds.id, version: graphBuilds.version })
        .from(graphBuilds).where(eq(graphBuilds.status, "active")).orderBy(asc(graphBuilds.id)).for("update");
      const [last] = await tx.select({ version: graphBuilds.version }).from(graphBuilds)
        .orderBy(desc(graphBuilds.version)).limit(1).for("update");
      const version = (last?.version ?? 0) + 1;
      const versions = [version, version + 1];
      const accounts: Account[] = [];
      for (const role of ["admin", "user"] as const) {
        const username = `${marker}-${role}`;
        const password = randomBytes(24).toString("base64url");
        const salt = randomBytes(16).toString("hex");
        const passwordHash = `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
        const email = `${username}@example.invalid`;
        const [created] = await tx.insert(users).values({ name: `Graph E2E ${role}`, email, role });
        const id = Number(created.insertId);
        await tx.insert(localUsers).values({
          userId: id, username, displayName: `Graph E2E ${role}`, email, role, passwordHash,
          status: "active", emailVerifiedAt: new Date(), sessionVersion: 1
        });
        accounts.push({ id, username, password, role });
      }
      await tx.insert(graphBuilds).values([
        { version, status: "building", nodeCount: 4, edgeCount: 6, triggeredBy: accounts[0]!.id, stats: { fixture: marker } },
        { version: version + 1, status: "building", nodeCount: 1, edgeCount: 0, triggeredBy: accounts[0]!.id, stats: { fixture: marker } }
      ]);
      const types = ["resource", "expert", "journal", "subject"];
      await tx.insert(graphNodes).values(types.map((nodeType) => ({
        graphVersion: version, nodeType, entityId: marker, label: `${nodeType} ${marker}`,
        subject: "工学", degree: 2, summary: privateSentinel, meta: { private: privateSentinel }
      })));
      const nodes = await tx.select({ id: graphNodes.id, nodeType: graphNodes.nodeType, entityId: graphNodes.entityId })
        .from(graphNodes).where(eq(graphNodes.graphVersion, version)).orderBy(asc(graphNodes.id));
      await tx.insert(graphEdges).values(edgePairs.map(([src, dst]) => ({
        graphVersion: version, srcId: nodes[src]!.id, dstId: nodes[dst]!.id,
        edgeType: "related", evidenceText: privateSentinel, evidenceId: privateSentinel
      })));
      await tx.insert(graphNodes).values({ graphVersion: version + 1, nodeType: "resource", entityId: `${marker}-replacement`, label: "Replacement fixture" });
      if (originalActive.length) await tx.update(graphBuilds).set({ status: "retired" })
        .where(inArray(graphBuilds.id, originalActive.map((row) => row.id)));
      await tx.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, version));
      return { accounts, versions, originalActive, nodeKeys: nodes.map((node) => `${node.nodeType}:${node.entityId}`), replacementKey: `resource:${marker}-replacement` };
    });

    const admin = await newPage();
    await login(admin, fixture.accounts[0]!);
    await captureExportPage(admin, testInfo, "runtime-export-admin-session");

    const dictionary = success(await query<Dictionary>(admin, "runtimeExport.dataDictionary"));
    expect(dictionary.auditPagination).toEqual({
      continuation: ["auditSnapshotId", "pageSize", "from", "to", "keyword"],
      termination: "hasMore=false; nextPage=null", missingSnapshot: "PRECONDITION_FAILED"
    });
    expect(dictionary.scope).toBe("metadata_allowlist");
    expect(dictionary.limits.maxGraphEdgesPerPage).toBe(1000);
    expect(dictionary.limits.maxGraphEdgesPerPage).toBe(dictionary.limits.maxPageSize);
    expect(dictionary.graphPagination).toMatchObject({
      order: "nodes_then_edges", continuation: ["graphVersion", "pageSize"], versionMismatch: "CONFLICT"
    });
    const graphDictionary = dictionary.objects.find((item) => item.key === "visibleGraph");
    expect(graphDictionary?.sources).toEqual(["graph_nodes", "graph_edges"]);
    const columns = graphDictionary!.fields.map((field) => field.name);
    expect(columns).toEqual(expect.arrayContaining(["source", "recordType", "graphVersion", "nodeKey", "sourceNodeKey", "targetNodeKey", "exportedAt"]));
    for (const field of ["summary", "meta", "evidenceText", "evidenceId", "passwordHash", "token"]) expect(columns).not.toContain(field);
    const expectedEdges = edgePairs.map(([src, dst]) => `${fixture!.nodeKeys[src]}->${fixture!.nodeKeys[dst]}:related`).sort();
    const traversals: Array<{ pageSize: number; pages: GraphPage[] }> = [];
    const csvTraversals: Array<{ pageSize: number; pages: CsvPage[] }> = [];

    for (const pageSize of [2, 3]) {
      const pages: GraphPage[] = [];
      const rows: GraphRow[] = [];
      const total = fixture.nodeKeys.length + expectedEdges.length;
      const maxPages = Math.ceil(total / pageSize);
      let page: number | null = 1;
      let graphVersion: number | undefined;
      while (page !== null) {
        expect(pages.length, "Pagination must terminate without repeating pages").toBeLessThan(maxPages);
        const result: GraphPage = success(await query<GraphPage>(admin, "runtimeExport.export", {
          object: "visibleGraph", format: "json", page, pageSize,
          ...(graphVersion === undefined ? {} : { graphVersion })
        }));
        expect(result).toMatchObject({ object: "visibleGraph", format: "json", graphVersion: fixture.versions[0], scope: dictionary.scope, schemaVersion: dictionary.schemaVersion });
        expect(Number.isFinite(Date.parse(result.exportedAt))).toBe(true);
        expect(result.columns).toEqual(columns);
        expect(result.rowCount).toBe(Math.min(pageSize, total - rows.length));
        expect(result.rows).toHaveLength(result.rowCount);
        for (const row of result.rows) {
          expect(Object.keys(row)).toEqual(columns);
          expect(row.exportedAt).toBe(result.exportedAt);
          expect(row.source).toBe(row.recordType === "node" ? "graph_nodes" : "graph_edges");
          expect(row.graphVersion).toBe(fixture.versions[0]);
        }
        rows.push(...result.rows);
        expect(result.hasMore).toBe(rows.length < total);
        expect(result.truncated).toBe(result.hasMore);
        expect(result.nextPage).toBe(result.hasMore ? page + 1 : null);
        graphVersion = result.graphVersion;
        pages.push(result);
        page = result.nextPage;
      }
      expect(pages).toHaveLength(maxPages);
      expect(rows.map((row) => row.recordType)).toEqual(["node", "node", "node", "node", ...Array(6).fill("edge")]);
      expect(rows.filter((row) => row.recordType === "node").map((row) => row.nodeKey)).toEqual(fixture.nodeKeys);
      const exportedEdges = rows.filter((row) => row.recordType === "edge")
        .map((row) => `${row.sourceNodeKey}->${row.targetNodeKey}:${row.edgeType}`).sort();
      expect(exportedEdges).toEqual(expectedEdges);
      expect(new Set(exportedEdges).size).toBe(6);
      expect(JSON.stringify(rows)).not.toContain(privateSentinel);
      const exhausted = success(await query<GraphPage>(admin, "runtimeExport.export", {
        object: "visibleGraph", page: maxPages + 1, pageSize, graphVersion
      }));
      expect(exhausted).toMatchObject({ graphVersion, rowCount: 0, rows: [], hasMore: false, nextPage: null });
      const repeated = success(await query<GraphPage>(admin, "runtimeExport.export", {
        object: "visibleGraph", page: 2, pageSize, graphVersion
      }));
      expect(repeated.columns).toEqual(columns);
      expect(repeated.rows.map(businessRow)).toEqual(pages[1]!.rows.map(businessRow));
      expect(repeated.rows.every((row) => row.exportedAt === repeated.exportedAt)).toBe(true);
      expect(repeated.nextPage).toBe(pages[1]!.nextPage);
      traversals.push({ pageSize, pages });

      // Follow CSV's own continuation until exhaustion, including node/edge mixed pages.
      const csvPages: CsvPage[] = [];
      const csvRows: Record<string, string>[] = [];
      let csvNumber: number | null = 1;
      let csvVersion: number | undefined;
      while (csvNumber !== null) {
        expect(csvPages.length).toBeLessThan(maxPages);
        const csvPage: CsvPage = success(await query<CsvPage>(admin, "runtimeExport.export", {
          object: "visibleGraph", format: "csv", page: csvNumber, pageSize,
          ...(csvVersion === undefined ? {} : { graphVersion: csvVersion })
        }));
        const jsonPage = pages[csvNumber - 1]!;
        expect(csvPage).toMatchObject({
          object: "visibleGraph", format: "csv", scope: dictionary.scope, schemaVersion: dictionary.schemaVersion,
          graphVersion: fixture.versions[0], rowCount: jsonPage.rowCount,
          hasMore: jsonPage.hasMore, nextPage: jsonPage.nextPage, truncated: jsonPage.truncated
        });
        expect(csvPage.columns).toEqual(columns);
        expect(csvPage.csv.charCodeAt(0)).toBe(0xFEFF);
        expect(Number.isFinite(Date.parse(csvPage.exportedAt))).toBe(true);
        const decoded = parseCsv(csvPage.csv);
        expect(decoded).toEqual(jsonPage.rows.map((row) => Object.fromEntries(columns.map((column) => [
          column, column === "exportedAt" ? csvPage.exportedAt : row[column] == null ? "" : String(row[column])
        ]))));
        csvRows.push(...decoded);
        csvPages.push(csvPage);
        csvVersion = csvPage.graphVersion;
        csvNumber = csvPage.nextPage;
      }
      expect(csvPages).toHaveLength(maxPages);
      expect(csvRows.map(graphIdentity)).toEqual(rows.map(graphIdentity));
      expect(new Set(csvRows.map(graphIdentity)).size).toBe(total);
      expect(csvRows.filter((row) => row.recordType === "edge")).toHaveLength(6);
      expect(JSON.stringify(csvRows)).not.toContain(privateSentinel);
      const csvExhausted = success(await query<CsvPage>(admin, "runtimeExport.export", {
        object: "visibleGraph", format: "csv", page: maxPages + 1, pageSize, graphVersion
      }));
      expect(csvExhausted).toMatchObject({ graphVersion, rowCount: 0, hasMore: false, nextPage: null });
      expect(parseCsv(csvExhausted.csv)).toEqual([]);
      csvTraversals.push({ pageSize, pages: csvPages });
    }

    const missingVersion = await query(admin, "runtimeExport.export", { object: "visibleGraph", page: 2, pageSize: 2 });
    denied(missingVersion, 412, "PRECONDITION_FAILED");
    denied(await query(admin, "runtimeExport.export", { object: "visibleGraph", format: "csv", page: 2, pageSize: 2 }), 412, "PRECONDITION_FAILED");
    const bound = success(await query<GraphPage>(admin, "runtimeExport.export", { object: "visibleGraph", page: 1, pageSize: 2 }));
    expect(bound.graphVersion).toBe(fixture.versions[0]);
    expect(bound.nextPage).toBe(2);
    await db.transaction(async (tx) => {
      await tx.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.version, fixture!.versions[0]!));
      await tx.update(graphBuilds).set({ status: "active" }).where(eq(graphBuilds.version, fixture!.versions[1]!));
    });
    const stale = await query(admin, "runtimeExport.export", { object: "visibleGraph", page: bound.nextPage, pageSize: 2, graphVersion: bound.graphVersion });
    denied(stale, 409, "CONFLICT");
    const staleCsv = await query(admin, "runtimeExport.export", { object: "visibleGraph", format: "csv", page: bound.nextPage, pageSize: 2, graphVersion: bound.graphVersion });
    denied(staleCsv, 409, "CONFLICT");
    const fresh = success(await query<GraphPage>(admin, "runtimeExport.export", { object: "visibleGraph", pageSize: 2 }));
    expect(fresh).toMatchObject({ graphVersion: fixture.versions[1], rowCount: 1, hasMore: false, nextPage: null });
    expect(fresh.rows.map((row) => row.nodeKey)).toEqual([fixture.replacementKey]);

    const user = await newPage();
    await login(user, fixture.accounts[1]!);
    const userDictionary = await query(user, "runtimeExport.dataDictionary");
    const userExport = await query(user, "runtimeExport.export", { object: "visibleGraph", graphVersion: fixture.versions[1], pageSize: 2 });
    denied(userDictionary, 403, "FORBIDDEN");
    denied(userExport, 403, "FORBIDDEN");
    expect(pageErrors).toEqual([]);
    expect(new Set(requestOrigins)).toEqual(new Set([BASE_URL, API_ORIGIN]));
    const evidencePath = testInfo.outputPath("runtime-export-graph-evidence.json");
    writeFileSync(evidencePath, JSON.stringify({
      mode: "Real UI login, then protected API requests from the same browser session; no runtime export button exists.",
      frontend: BASE_URL, apiOrigin: API_ORIGIN, capturedAt: new Date().toISOString(),
      viewport, dictionary, traversals, csvTraversals, missingVersion, stale, staleCsv, fresh,
      ordinaryUser: { dictionary: userDictionary, export: userExport }
    }, null, 2));
    await testInfo.attach("runtime-export-api-evidence", { path: evidencePath, contentType: "application/json" });
  } finally {
    try {
      await Promise.all(contexts.map((context) => context.close()));
    } finally {
      try {
        if (fixture) {
          const owned = fixture;
          const userIds = owned.accounts.map((account) => account.id);
          await db.transaction(async (tx) => {
            await tx.delete(graphEdges).where(inArray(graphEdges.graphVersion, owned.versions));
            await tx.delete(graphNodes).where(inArray(graphNodes.graphVersion, owned.versions));
            await tx.delete(graphBuilds).where(inArray(graphBuilds.version, owned.versions));
            if (owned.originalActive.length) await tx.update(graphBuilds).set({ status: "active" })
              .where(inArray(graphBuilds.id, owned.originalActive.map((row) => row.id)));
            await tx.delete(schema.authVerificationTokens).where(inArray(schema.authVerificationTokens.userId, userIds));
            await tx.delete(schema.authSecurityEvents).where(inArray(schema.authSecurityEvents.userId, userIds));
            await tx.delete(schema.auditLogs).where(inArray(schema.auditLogs.actorId, userIds));
            await tx.delete(schema.userProfiles).where(inArray(schema.userProfiles.userId, userIds));
            await tx.delete(localUsers).where(inArray(localUsers.userId, userIds));
            await tx.delete(users).where(inArray(users.id, userIds));
          });
          const restored = await db.select({ id: graphBuilds.id, version: graphBuilds.version }).from(graphBuilds)
            .where(eq(graphBuilds.status, "active")).orderBy(asc(graphBuilds.id));
          expect(restored).toEqual(owned.originalActive);
          expect(await db.select({ id: users.id }).from(users).where(inArray(users.id, userIds))).toHaveLength(0);
          expect(await db.select({ id: graphNodes.id }).from(graphNodes).where(inArray(graphNodes.graphVersion, owned.versions))).toHaveLength(0);
          expect(await db.select({ id: graphEdges.id }).from(graphEdges).where(inArray(graphEdges.graphVersion, owned.versions))).toHaveLength(0);
          writeFileSync(testInfo.outputPath("fixture-cleanup.json"), JSON.stringify({
            activeVersionsRestored: restored.map((row) => row.version), remainingFixtureUsers: 0,
            remainingFixtureNodes: 0, remainingFixtureEdges: 0, removedVersions: owned.versions
          }, null, 2));
        }
      } finally {
        try {
          if (ownsLock) await lockConnection.query("SELECT RELEASE_LOCK('e2e_runtime_export_graph')");
        } finally {
          lockConnection.release();
        }
      }
    }
  }
});
}
