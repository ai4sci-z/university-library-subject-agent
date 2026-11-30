import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAsyncMatchesInOrder } from "../src/lib/bounded-async-collect.ts";

const defer = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

test("bounded async collector keeps peak concurrency at four, preserves input order and stops after the limit window", async () => {
  let active = 0;
  let peak = 0;
  const started: number[] = [];
  const completed: number[] = [];

  const matches = await collectAsyncMatchesInOrder(
    Array.from({ length: 20 }, (_, index) => index),
    { concurrency: 4, limit: 3 },
    async (value) => {
      started.push(value);
      active += 1;
      peak = Math.max(peak, active);
      try {
        await defer((4 - value % 4) * 2);
        completed.push(value);
        return value % 2 === 0 ? `eligible-${value}` : null;
      } finally {
        active -= 1;
      }
    }
  );

  assert.equal(peak, 4);
  assert.ok(peak <= 4);
  assert.deepEqual(matches, ["eligible-0", "eligible-2", "eligible-4"],
    "completion timing must not reorder eligible candidates");
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7],
    "once a window reaches limit, later candidate windows must not start");
  assert.notDeepEqual(completed, started, "fixture must actually complete out of order");
});

test("bounded async collector propagates inspection failures and does not start a later window", async () => {
  const started: number[] = [];
  await assert.rejects(collectAsyncMatchesInOrder(
    Array.from({ length: 12 }, (_, index) => index),
    { concurrency: 4, limit: 3 },
    async (value) => {
      started.push(value);
      if (value === 5) throw new Error("lineage inspection failed");
      return null;
    }
  ), /lineage inspection failed/);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7]);
});
