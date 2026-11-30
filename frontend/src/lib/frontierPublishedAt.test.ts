import assert from "node:assert/strict";
import { test } from "node:test";
import { frontierPublishedAtInput, parseFrontierPublishedAt } from "./frontierPublishedAt";

test("historical Beijing time maps to the exact UTC instant, including seconds", () => {
  assert.equal(parseFrontierPublishedAt("2020-02-29T00:15:37")?.toISOString(), "2020-02-28T16:15:37.000Z");
  assert.equal(parseFrontierPublishedAt("2024-12-31T23:59")?.toISOString(), "2024-12-31T15:59:00.000Z");
});

test("edit prefill crosses midnight and year boundaries without losing seconds", () => {
  assert.equal(frontierPublishedAtInput("2023-12-31T16:00:05.000Z"), "2024-01-01T00:00:05");
  assert.equal(frontierPublishedAtInput(new Date("2020-02-28T16:15:37Z")), "2020-02-29T00:15:37");
  assert.equal(frontierPublishedAtInput("2020-02-29T00:15:37+08:00"), "2020-02-29T00:15:37");
});

test("fixed UTC+08:00 business time accepts clocks inside foreign DST gaps", () => {
  assert.equal(parseFrontierPublishedAt("2026-03-08T02:30:00")?.toISOString(), "2026-03-07T18:30:00.000Z");
  assert.equal(parseFrontierPublishedAt("2026-11-01T01:30:00")?.toISOString(), "2026-10-31T17:30:00.000Z");
  assert.equal(parseFrontierPublishedAt("1990-07-01T12:00:00")?.toISOString(), "1990-07-01T04:00:00.000Z");
});

test("empty, partial, impossible and timezone-bearing wall clocks are rejected", () => {
  for (const value of ["", " ", "garbage", "2026-09-17", "2026-09-17T12:",
    "2026-02-29T12:00", "2024-02-30T12:00", "1900-02-29T12:00", "2026-04-31T12:00",
    "2026-00-01T12:00", "2026-13-01T12:00", "2026-01-00T12:00", "2026-01-32T12:00",
    "2026-01-01T24:00", "2026-01-01T12:60", "2026-01-01T12:00:60",
    "2026-01-01T12:00Z", "2026-01-01T12:00+08:00", "2026-01-01 12:00",
    "2026-1-1T12:00", "2026-01-01T12:00:00.123", " 2026-01-01T12:00"]) {
    assert.equal(parseFrontierPublishedAt(value), null, value);
  }
});

test("MySQL datetime bounds are checked on the stored UTC instant", () => {
  assert.equal(parseFrontierPublishedAt("1000-01-01T07:59:59"), null);
  assert.equal(parseFrontierPublishedAt("1000-01-01T08:00")?.toISOString(), "1000-01-01T00:00:00.000Z");
  assert.equal(parseFrontierPublishedAt("9999-12-31T23:59:59")?.toISOString(), "9999-12-31T15:59:59.000Z");
  for (const value of ["0000-01-01T12:00", "0999-12-31T12:00", "10000-01-01T12:00"]) {
    assert.equal(parseFrontierPublishedAt(value), null);
  }
});

test("absent or invalid stored timestamps stay empty instead of becoming now", () => {
  for (const value of [null, "", "bad-date", "2026-09-17T12:00:00", new Date(NaN)]) {
    assert.equal(frontierPublishedAtInput(value), "");
  }
});

test("editing and repeated saves keep the persisted instant in different host timezones", () => {
  const originalTimezone = process.env.TZ;
  try {
    for (const timezone of ["UTC", "Asia/Shanghai", "America/Los_Angeles", "Pacific/Kiritimati"]) {
      process.env.TZ = timezone;
      const original = "2020-02-28T16:15:37.000Z";
      const input = frontierPublishedAtInput(original);
      assert.equal(input, "2020-02-29T00:15:37", timezone);
      assert.equal(parseFrontierPublishedAt(input)?.toISOString(), original, timezone);
      const changed = parseFrontierPublishedAt("2021-01-01T00:05:09")!;
      assert.equal(changed.toISOString(), "2020-12-31T16:05:09.000Z", timezone);
      assert.equal(frontierPublishedAtInput(changed), "2021-01-01T00:05:09", timezone);
    }
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  }
});
