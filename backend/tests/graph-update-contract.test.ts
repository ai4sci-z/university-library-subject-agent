import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { GRAPH_UPDATE_LIMITS, graphUpdateCreateInput, nextGraphUpdateSlot } from "../src/lib/graph-update-contract.ts";

const manual = () => ({ requestKey: randomUUID(), name: "Graph maintenance", mode: "full", trigger: "manual" });
const scheduled = () => ({ ...manual(), mode: "incremental", trigger: "scheduled", runAt: "2026-09-20T09:00:00+08:00" });

test("graph update contract exposes bounded scheduling, admission and recovery policy", () => {
  assert.deepEqual(GRAPH_UPDATE_LIMITS, {
    minRepeatMinutes: 15, maxRepeatMinutes: 10_080, maxActiveTasks: 100,
    maxPendingRuns: 100, retryLimit: 3, maxAttempts: 3, timezone: "Asia/Shanghai"
  });
});

test("create accepts manual, one-shot and fixed-period schedules with explicit timezone", () => {
  const input = manual();
  assert.deepEqual(graphUpdateCreateInput.parse({ ...input, name: "  Graph maintenance  " }), input);
  assert.equal(graphUpdateCreateInput.parse(scheduled()).repeatMinutes, undefined);
  for (const repeatMinutes of [15, 60, 10_080]) {
    assert.equal(graphUpdateCreateInput.parse({ ...scheduled(), repeatMinutes }).repeatMinutes, repeatMinutes);
  }
  for (const runAt of ["2026-09-20T01:00:00Z", "2026-09-19T20:00:00-05:00", "2026-09-20T09:00:00.123+08:00"]) {
    assert.equal(graphUpdateCreateInput.parse({ ...scheduled(), runAt }).runAt, runAt);
  }
  assert.equal(graphUpdateCreateInput.parse({ ...input, name: "x".repeat(120) }).name.length, 120);
});

test("create rejects unknown fields, coercion, invalid enums, names and schedule combinations", () => {
  for (const field of ["id", "createdBy", "enabled", "nextRunAt", "status", "leaseOwner", "requestHash", "maxAttempts"]) {
    assert.equal(graphUpdateCreateInput.safeParse({ ...manual(), [field]: 1 }).success, false, field);
  }
  const invalid: unknown[] = [
    null, [], {}, { ...manual(), requestKey: "not-a-uuid" }, { ...manual(), requestKey: 42 },
    { ...manual(), name: "" }, { ...manual(), name: " \t " }, { ...manual(), name: "x".repeat(121) },
    ...["\u0000", "\t", "\n", "\r", "\u001f", "\u007f"].map((char) => ({ ...manual(), name: `bad${char}name` })),
    { ...manual(), name: 123 }, { ...manual(), mode: "noop" }, { ...manual(), mode: "FULL" },
    { ...manual(), trigger: "retry" }, { ...manual(), runAt: scheduled().runAt },
    { ...manual(), repeatMinutes: 15 }, { ...scheduled(), runAt: undefined },
    { ...scheduled(), runAt: null }, { ...scheduled(), runAt: "2026-09-20T09:00:00" },
    { ...scheduled(), runAt: "2026-02-30T09:00:00Z" }, { ...scheduled(), runAt: new Date() },
    ...[null, "15", 0, -15, 14, 15.5, 10_081, Infinity, NaN].map((repeatMinutes) => ({ ...scheduled(), repeatMinutes }))
  ];
  for (const input of invalid) assert.equal(graphUpdateCreateInput.safeParse(input).success, false, JSON.stringify(input));
});

test("one-shot scheduling has no next slot", () => {
  assert.equal(nextGraphUpdateSlot(new Date("2026-09-20T01:00:00Z"), null, new Date("2026-09-25T01:00:00Z")), null);
});

test("periodic slots stay anchored and coalesce missed intervals into the first future occurrence", () => {
  const slot = new Date("2026-09-20T09:00:00.123+08:00");
  const cases = [
    ["2026-09-20T00:59:59.999Z", "2026-09-20T01:15:00.123Z"],
    ["2026-09-20T01:00:00.123Z", "2026-09-20T01:15:00.123Z"],
    ["2026-09-20T01:14:59.999Z", "2026-09-20T01:15:00.123Z"],
    ["2026-09-20T01:15:00.123Z", "2026-09-20T01:30:00.123Z"],
    ["2026-09-20T04:47:02.000Z", "2026-09-20T05:00:00.123Z"],
    ["2026-10-20T01:00:00.123Z", "2026-10-20T01:15:00.123Z"]
  ];
  for (const [now, expected] of cases) {
    assert.equal(nextGraphUpdateSlot(slot, 15, new Date(now!))?.toISOString(), expected);
  }
  assert.equal(slot.toISOString(), "2026-09-20T01:00:00.123Z", "schedule calculation must not mutate its anchor");
  assert.equal(nextGraphUpdateSlot(new Date("2026-09-20T23:50:00Z"), 15, new Date("2026-09-20T23:51:00Z"))?.toISOString(), "2026-09-21T00:05:00.000Z");
  assert.equal(nextGraphUpdateSlot(slot, 10_080, slot)?.toISOString(), "2026-09-27T01:00:00.123Z");
});

test("periodic schedule rejects invalid clocks and intervals instead of creating unbounded work", () => {
  const date = new Date("2026-09-20T01:00:00Z");
  for (const interval of [-1, 0, 14, 15.5, 10_081, Infinity, NaN]) {
    assert.throws(() => nextGraphUpdateSlot(date, interval, date), /Invalid graph update schedule/);
  }
  assert.throws(() => nextGraphUpdateSlot(new Date(NaN), 15, date), /Invalid graph update schedule/);
  assert.throws(() => nextGraphUpdateSlot(date, 15, new Date(NaN)), /Invalid graph update schedule/);
});
