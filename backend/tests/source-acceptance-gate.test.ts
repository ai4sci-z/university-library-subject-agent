import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceDatabaseEnabled } from "./fixtures/source-acceptance.ts";

const testDatabase = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";

test("source acceptance honors the required MySQL root gate while excluding production and other databases", () => {
  const keys = ["RUN_SOURCE_DB_ACCEPTANCE", "REQUIRE_MYSQL_INTEGRATION", "DATABASE_URL"];
  const before = keys.map((key) => process.env[key]);
  try {
    delete process.env.RUN_SOURCE_DB_ACCEPTANCE;
    delete process.env.REQUIRE_MYSQL_INTEGRATION;
    process.env.DATABASE_URL = testDatabase;
    assert.equal(sourceDatabaseEnabled(), false);
    process.env.REQUIRE_MYSQL_INTEGRATION = "1";
    assert.equal(sourceDatabaseEnabled(), true);
    delete process.env.REQUIRE_MYSQL_INTEGRATION;
    process.env.RUN_SOURCE_DB_ACCEPTANCE = "1";
    assert.equal(sourceDatabaseEnabled(), true);
    for (const override of [{ port: "3306" }, { pathname: "/subject_agent" }, { hostname: "example.invalid" }, { username: "root" }, { search: "?x=1" }]) {
      // Only parse addresses; no connection is opened by this environment-boundary test.
      const url = Object.assign(new URL(testDatabase), override);
      process.env.DATABASE_URL = url.href;
      assert.equal(sourceDatabaseEnabled(), false);
    }
  } finally {
    keys.forEach((key, index) => { if (before[index] === undefined) delete process.env[key]; else process.env[key] = before[index]; });
  }
});
