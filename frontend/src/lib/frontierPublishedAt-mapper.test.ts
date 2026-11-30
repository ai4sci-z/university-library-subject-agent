import assert from "node:assert/strict";
import { test } from "node:test";
import { mapDatabaseFrontier } from "./apiMappers";

const base = { id: 37, subject: "理学", newsType: "news" as const, title: "SW23 publication time",
  sourceName: "SW23 source", summary: "Publication date contract" };

test("public frontier date follows Beijing midnight across leap days and year boundaries", () => {
  const cases = [
    ["2020-02-28T15:59:59.000Z", "2020-02-28"],
    ["2020-02-28T16:00:00.000Z", "2020-02-29"],
    ["2020-02-29T15:59:59.000Z", "2020-02-29"],
    ["2020-02-29T16:00:00.000Z", "2020-03-01"],
    ["2023-12-31T16:05:09.000Z", "2024-01-01"],
    ["2024-01-01T00:05:09+08:00", "2024-01-01"]
  ];
  for (const [publishedAt, expected] of cases) {
    assert.equal(mapDatabaseFrontier({ ...base, publishedAt }).date, expected, publishedAt);
    assert.equal(mapDatabaseFrontier({ ...base, publishedAt: new Date(publishedAt!) }).date, expected, publishedAt);
  }
});

test("missing or invalid frontier publication time keeps the public fallback", () => {
  for (const publishedAt of [null, "", "bad-date", new Date(NaN)]) {
    assert.equal(mapDatabaseFrontier({ ...base, publishedAt }).date, "待更新");
  }
});

test("frontier mapping preserves its content fields and is independent of host timezone", () => {
  const originalTimezone = process.env.TZ;
  try {
    for (const timezone of ["UTC", "Asia/Shanghai", "America/Los_Angeles", "Pacific/Kiritimati"]) {
      process.env.TZ = timezone;
      const mapped = mapDatabaseFrontier({ ...base, publishedAt: "2020-02-28T16:15:37Z" });
      assert.equal(mapped.date, "2020-02-29", timezone);
      assert.equal(mapped.id, "db-frontier-37");
      assert.equal(mapped.title, base.title);
      assert.equal(mapped.source, base.sourceName);
      assert.equal(mapped.summary, base.summary);
      assert.equal(mapped.type, "行业新闻");
    }
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  }
});
