import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("SW03 sort integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}
let client: typeof import("../src/db/client.js") | undefined;
after(async () => { await client?.pool.end(); });

const sorts = ["recent", "year_desc", "year_asc"] as const;
type Sort = typeof sorts[number];
type Filters = { keyword: string; subject?: string; type?: string; fromYear?: number; toYear?: number; sort?: Sort };
const identity = (row: { sourceKind: unknown; id: unknown }) => `${row.sourceKind}:${row.id}`;

test("SW03 mixed resource/catalog sorting uses real isolated MySQL", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const { appRouter } = await import("../src/api/root.js");
  client = await import("../src/db/client.js");
  const schema = await import("../src/db/schema.js");
  const mysql = await import("mysql2/promise");
  const { drizzle } = await import("drizzle-orm/mysql2");
  const root = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", timezone: "Z" });
  const cloneName = `resource_sort_${randomUUID().replaceAll("-", "")}`;
  let clonePool: ReturnType<typeof mysql.createPool> | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    try {
      await clonePool?.end();
      await root.query(`drop database if exists \`${cloneName}\``);
      const [remaining] = await root.query("select schema_name from information_schema.schemata where schema_name = ?", [cloneName]);
      assert.deepEqual(remaining, []);
      t.diagnostic("Private clone cleanup verified; base schema and data were not modified");
    } finally { await root.end(); }
  });
  await root.query(`create database \`${cloneName}\``);
  for (const table of ["resources", "subject_databases", "experts", "users", "audit_logs"]) {
    await root.query(`create table \`${cloneName}\`.\`${table}\` like subject_agent_test.\`${table}\``);
  }
  clonePool = mysql.createPool({ host: "127.0.0.1", port: 3307, user: "root", password: "test_root_password", database: cloneName, timezone: "Z" });
  const db = drizzle(clonePool, { schema, mode: "default" });
  // Replace only the transport; production UNION, transactions and audit writes stay real.
  for (const method of ["query", "execute", "getConnection"] as const) {
    t.mock.method(client.pool, method, clonePool[method].bind(clonePool));
  }
  const { parseCsv } = await import("../src/lib/csv-parser.js");
  const marker = `sort-${randomUUID()}`;
  const actorIds: number[] = [];
  type Fixture = { key: string; sourceKind: "resource" | "catalog"; id: number; title: string;
    publicationYear: number | null; citations: number | null; publishedAt: Date; subject: string; resourceType: "paper" | "journal"; status: string };
  const fixtures: Fixture[] = [];
  const [actor] = await db.insert(schema.users).values({ name: "Sort verification admin", email: `${marker}@example.invalid`, role: "admin" });
  actorIds.push(Number(actor.insertId));
  const anonymous = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  const admin = appRouter.createCaller({ user: { id: actorIds[0]!, name: "Sort verification admin", role: "admin" }, authMethod: "local", requestId: marker });
  const search = (input: Filters, page = 1, pageSize = 100) => anonymous.resources.unifiedSearch({ ...input, page, pageSize } as Parameters<typeof anonymous.resources.unifiedSearch>[0]);
  const csvExport = (input: Filters) => anonymous.resources.export({ ...input, scope: "all" } as Parameters<typeof anonymous.resources.export>[0]);
  const runtimeExport = (input: Filters, format: "json" | "csv", page: number, pageSize: number) => {
    const { type, ...filters } = input;
    return admin.runtimeExport.export({ ...filters, resourceType: type, object: "resourceSearch", format, page, pageSize } as Parameters<typeof admin.runtimeExport.export>[0]);
  };

  // The explicit oracle below is intentionally independent of the production comparator.
  const years = [null, 2020, 2024, 2024, 2024, 2022, null, 2022];
  const dates = [2030, 2028, 2025, 2027, 2027, 2026, 2026, 2026];
  for (const sourceKind of ["resource", "catalog"] as const) {
    for (let index = 0; index < years.length; index++) {
      const key = `${sourceKind === "resource" ? "r" : "c"}${index}`;
      const publicationYear = sourceKind === "catalog" && index === 1 ? 2019 : years[index]!;
      const publishedAt = new Date(Date.UTC(sourceKind === "catalog" && index < 2 ? dates[index]! + 1 : dates[index]!, 0, 1));
      const title = `${marker}-${key}`;
      let id: number;
      if (sourceKind === "resource") {
        const [row] = await db.insert(schema.resources).values({ title, subject: "工学", resourceType: "paper",
          status: "published", publicationYear, citations: index * 11, createdAt: publishedAt, sourceName: `${marker}-source`, author: "Sort fixture author" });
        id = Number(row.insertId);
      } else {
        const [row] = await db.insert(schema.subjectDatabases).values({ name: title, subject: "工学", databaseType: "journal",
          status: "published", latestIssuePublishedAt: publicationYear === null ? null : new Date(Date.UTC(publicationYear, 5, 1)),
          updatedAt: publishedAt, metadataSourceName: `${marker}-source`, publisher: "Sort fixture publisher" });
        id = Number(row.insertId);
      }
      fixtures.push({ key, sourceKind, id, title, publicationYear, citations: sourceKind === "resource" ? index * 11 : null, publishedAt, subject: "工学",
        resourceType: sourceKind === "resource" ? "paper" : "journal", status: "published" });
    }
    for (const status of ["draft", "pending", "rejected", "archived"] as const) {
      if (sourceKind === "resource") {
        await db.insert(schema.resources).values({ title: `${marker}-hidden-${status}`, subject: "工学",
          resourceType: "paper", status, publicationYear: 2024, createdAt: new Date("2032-01-01T00:00:00Z") });
      } else {
        await db.insert(schema.subjectDatabases).values({ name: `${marker}-hidden-${status}`, subject: "工学",
          databaseType: "journal", status, latestIssuePublishedAt: new Date("2024-01-01T00:00:00Z"), updatedAt: new Date("2032-01-01T00:00:00Z") });
      }
    }
  }
  const order: Record<Sort, string[]> = {
    recent: ["c0", "r0", "c1", "r1", "r4", "r3", "c4", "c3", "r7", "r6", "r5", "c7", "c6", "c5", "r2", "c2"],
    year_desc: ["r4", "r3", "c4", "c3", "r2", "c2", "r7", "r5", "c7", "c5", "r1", "c1", "c0", "r0", "r6", "c6"],
    year_asc: ["c1", "r1", "r7", "r5", "c7", "c5", "r4", "r3", "c4", "c3", "r2", "c2", "c0", "r0", "r6", "c6"]
  };
  const expected = (input: Filters) => order[input.sort ?? "recent"].map((key) => fixtures.find((row) => row.key === key)!)
    .filter((row) => (!input.subject || row.subject === input.subject)
      && (!input.type || row.resourceType === input.type)
      && (input.fromYear === undefined || row.publicationYear !== null && row.publicationYear >= input.fromYear)
      && (input.toYear === undefined || row.publicationYear !== null && row.publicationYear <= input.toYear)
      && (row.title.includes(input.keyword) || input.keyword === `${marker}-source`));

  for (const sort of sorts) {
    await t.test(`${sort}: stable merged order, NULL semantics, repeated pages without omissions or duplicates`, async () => {
      const input = { keyword: marker, sort };
      const rows = expected(input);
      for (const pageSize of [1, 3, 7, 100]) {
        const all: string[] = [];
        for (let page = 1; page <= Math.ceil(rows.length / pageSize); page++) {
          const result = await search(input, page, pageSize);
          assert.deepEqual({ total: result.total, sources: result.sources, truncated: result.truncated },
            { total: 16, sources: { resources: 8, catalogs: 8, experts: 0 }, truncated: false });
          assert.equal(result.page, page); assert.equal(result.pageSize, pageSize);
          assert.deepEqual(result.items.map(identity), rows.slice((page - 1) * pageSize, page * pageSize).map(identity));
          for (const row of result.items) assert.equal(row.citations, rows.find((fixture) => identity(fixture) === identity(row))!.citations);
          assert.deepEqual((await search(input, page, pageSize)).items, result.items, "Repeated page must stay stable across audit writes");
          all.push(...result.items.map(identity));
        }
        assert.deepEqual(all, rows.map(identity));
        assert.equal(new Set(all).size, rows.length);
        assert.deepEqual((await search(input, Math.ceil(rows.length / pageSize) + 1, pageSize)).items, []);
      }
      if (sort !== "recent") assert.ok(rows.slice(-4).every((row) => row.publicationYear === null));
    });

    await t.test(`${sort}: public CSV and paginated runtime JSON/CSV keep identical order and metadata`, async () => {
      const input = { keyword: marker, sort };
      const rows = expected(input);
      const csv = await csvExport(input);
      assert.equal(csv.charCodeAt(0), 0xFEFF);
      const exported = parseCsv(csv);
      assert.deepEqual(exported.map(identity), rows.map(identity));
      for (const [index, row] of exported.entries()) {
        const fixture = rows[index]!;
        assert.equal(row["标题"], fixture.title);
        assert.equal(row["年份"], fixture.publicationYear === null ? "" : String(fixture.publicationYear));
        assert.equal(row["引用数"], fixture.citations === null ? "" : String(fixture.citations));
        assert.equal(row["详情入口"], fixture.sourceKind === "resource" ? `/resources/db-resource-${fixture.id}` : `/journals/db-journal-${fixture.id}`);
      }
      for (const format of ["json", "csv"] as const) {
        const all: string[] = [];
        for (let page = 1; page <= 6; page++) {
          const result = await runtimeExport(input, format, page, 3);
          const decoded = result.format === "json" ? result.rows : parseCsv(result.csv);
          assert.deepEqual(decoded.map(identity), rows.slice((page - 1) * 3, page * 3).map(identity));
          assert.equal(result.rowCount, decoded.length);
          assert.equal(result.hasMore, page < 6);
          assert.equal(result.truncated, page < 6);
          assert.equal(result.nextPage, page < 6 ? page + 1 : null);
          for (const [index, row] of decoded.entries()) {
            const fixture = rows[(page - 1) * 3 + index]!;
            assert.equal(row.title, fixture.title);
            assert.equal(row.sourceName, `${marker}-source`);
            assert.equal(row.publicationYear, format === "json" ? fixture.publicationYear : String(fixture.publicationYear ?? ""));
            assert.equal(Object.hasOwn(row, "citations"), false, "Runtime export retains its existing safe field allowlist");
          }
          all.push(...decoded.map(identity));
        }
        assert.deepEqual(all, rows.map(identity));
        assert.equal(new Set(all).size, rows.length);
        const beyond = await runtimeExport(input, format, 7, 3);
        assert.equal(beyond.rowCount, 0); assert.equal(beyond.nextPage, null); assert.equal(beyond.hasMore, false);
      }
    });

    await t.test(`${sort}: keyword, subject, type and year filters agree across all three interfaces`, async () => {
      for (const filters of [
        { fromYear: 2022, toYear: 2024 }, { fromYear: 2024 }, { toYear: 2020 },
        { fromYear: 2024, toYear: 2024, type: "paper" }, { type: "journal" },
        { keyword: `${marker}-source`, subject: "工学" }, { subject: "理学" }, { keyword: `${marker}-absent` }
      ]) {
        const input = { keyword: marker, sort, ...filters };
        const rows = expected(input);
        const result = await search(input);
        assert.equal(result.total, rows.length);
        assert.deepEqual(result.items.map(identity), rows.map(identity));
        assert.deepEqual(parseCsv(await csvExport(input)).map(identity), rows.map(identity));
        for (const format of ["json", "csv"] as const) {
          const exported = await runtimeExport(input, format, 1, 100);
          assert.deepEqual((exported.format === "json" ? exported.rows : parseCsv(exported.csv)).map(identity), rows.map(identity));
          assert.equal(exported.hasMore, false);
        }
      }
    });
  }

  await t.test("omitted sort preserves existing recent order across search and both exports", async () => {
    const expectedIds = expected({ keyword: marker }).map(identity);
    assert.deepEqual((await search({ keyword: marker })).items.map(identity), expectedIds);
    assert.deepEqual(parseCsv(await csvExport({ keyword: marker })).map(identity), expectedIds);
    for (const format of ["json", "csv"] as const) {
      const result = await runtimeExport({ keyword: marker }, format, 1, 100);
      assert.deepEqual((result.format === "json" ? result.rows : parseCsv(result.csv)).map(identity), expectedIds);
    }
  });
  await t.test("invalid sort is rejected by actual callers before results or data export", async () => {
    for (const sort of ["bad", "", null, 42, ["year_asc"]]) {
      await assert.rejects(anonymous.resources.unifiedSearch({ keyword: marker, sort } as unknown as Parameters<typeof anonymous.resources.unifiedSearch>[0]), { code: "BAD_REQUEST" });
      await assert.rejects(anonymous.resources.export({ scope: "all", keyword: marker, sort } as unknown as Parameters<typeof anonymous.resources.export>[0]), { code: "BAD_REQUEST" });
      await assert.rejects(admin.runtimeExport.export({ object: "resourceSearch", keyword: marker, sort } as unknown as Parameters<typeof admin.runtimeExport.export>[0]), { code: "BAD_REQUEST" });
    }
  });
  await t.test("ordinary resources.list and scope=resources keep their original date order", async () => {
    const ids: number[] = [];
    for (const [index, publicationYear] of [2026, 2019, 2023].entries()) {
      const [row] = await db.insert(schema.resources).values({ title: `${marker}-ordinary-${index}`, subject: "工学", resourceType: "paper",
        status: "published", publicationYear, createdAt: new Date(Date.UTC(2026, 0, index + 1)) });
      ids.push(Number(row.insertId));
    }
    const input = { keyword: `${marker}-ordinary`, page: 1, pageSize: 100 };
    assert.deepEqual((await anonymous.resources.list(input)).items.map((row) => row.id), ids.toReversed());
    assert.deepEqual(parseCsv(await anonymous.resources.export({ ...input, scope: "resources" })).map((row) => Number(row.id)), ids.toReversed());
  });
  await t.test("scope=resources export applies the same year filters and sorting as the unified search", async () => {
    const sourceKeyword = `${marker}-single-source-filter`;
    await db.insert(schema.resources).values([
      { title: `${sourceKeyword}-old`, subject: "工学", resourceType: "paper", status: "published", publicationYear: 2019, createdAt: new Date("2026-01-03T00:00:00Z") },
      { title: `${sourceKeyword}-new`, subject: "工学", resourceType: "paper", status: "published", publicationYear: 2026, createdAt: new Date("2026-01-01T00:00:00Z") },
      { title: `${sourceKeyword}-middle`, subject: "工学", resourceType: "paper", status: "published", publicationYear: 2024, createdAt: new Date("2026-01-02T00:00:00Z") }
    ]);
    const input = { scope: "resources" as const, keyword: sourceKeyword, fromYear: 2024, toYear: 2026, sort: "year_asc" as const, page: 1, pageSize: 100 };
    const unifiedSearchResult = await search({ keyword: sourceKeyword, fromYear: 2024, toYear: 2026, sort: "year_asc", page: 1, pageSize: 100 });
    const exported = parseCsv(await anonymous.resources.export(input));
    assert.deepEqual(unifiedSearchResult.items.map((row) => row.id), exported.map((row) => Number(row.id)));
    assert.deepEqual(exported.map((row) => Number(row["年份"])), [2024, 2026]);
  });
});
