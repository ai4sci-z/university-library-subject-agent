import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeCostRowsByCurrency } from "../src/api/analytics.ts";

test("LLM costs stay separated by the pricing snapshot currency allowlist", () => {
  const result = summarizeCostRowsByCurrency([
    { currency: "CNY", estimatedCostMicros: 1_250_000, callCount: 2 },
    { currency: "USD", estimatedCostMicros: 2_500_000, callCount: 3 },
    { currency: null, estimatedCostMicros: 300_000, callCount: 1 },
    { currency: "EUR", estimatedCostMicros: 400_000, callCount: 1 },
    { currency: "cny", estimatedCostMicros: 500_000, callCount: 1 }
  ]);

  assert.deepEqual(result, {
    CNY: { estimatedCostMicros: 1_250_000, callCount: 2 },
    USD: { estimatedCostMicros: 2_500_000, callCount: 3 },
    unknown: { estimatedCostMicros: 1_200_000, callCount: 3 }
  });
  assert.equal("total" in result, false, "不同法币的微单位不得形成一个伪总额");
});

test("cost currency aggregation normalizes malformed numeric values without changing currency", () => {
  assert.deepEqual(summarizeCostRowsByCurrency([
    { currency: "USD", estimatedCostMicros: "1200.4", callCount: "2" },
    { currency: "CNY", estimatedCostMicros: -10, callCount: -1 },
    { currency: undefined, estimatedCostMicros: Number.NaN, callCount: Number.POSITIVE_INFINITY }
  ]), {
    CNY: { estimatedCostMicros: 0, callCount: 0 },
    USD: { estimatedCostMicros: 1_200, callCount: 2 },
    unknown: { estimatedCostMicros: 0, callCount: 0 }
  });
});

test("calls without a pricing snapshot remain explicitly unknown instead of free CNY", () => {
  const result = summarizeCostRowsByCurrency([
    { currency: null, estimatedCostMicros: null, callCount: 2 }
  ]);
  assert.deepEqual(result.CNY, { estimatedCostMicros: 0, callCount: 0 });
  assert.deepEqual(result.USD, { estimatedCostMicros: 0, callCount: 0 });
  assert.deepEqual(result.unknown, { estimatedCostMicros: 0, callCount: 2 });
});
