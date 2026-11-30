import assert from "node:assert/strict";
import { test } from "node:test";
import type { ZodType } from "zod";
import { resourcesRouter } from "../src/api/resources.ts";
import { runtimeExportRouter } from "../src/api/runtime-export.ts";

const contracts = [
  { name: "unifiedSearch", schema: resourcesRouter._def.procedures.unifiedSearch._def.inputs[0] as ZodType, input: {} },
  { name: "publicCsv", schema: resourcesRouter._def.procedures.export._def.inputs[0] as ZodType, input: { scope: "all" } },
  { name: "runtimeExport", schema: runtimeExportRouter._def.procedures.export._def.inputs[0] as ZodType, input: { object: "resourceSearch" } }
];

test("SW03 sorting survives validation consistently in search and both export contracts", () => {
  for (const contract of contracts) {
    for (const sort of ["recent", "year_desc", "year_asc"]) {
      const parsed = contract.schema.parse({ ...contract.input, sort }) as { sort?: string };
      assert.equal(parsed.sort, sort, `${contract.name} must not silently discard sorting`);
    }
  }
});

test("SW03 sort is optional for existing callers and rejects non-enum SQL or malformed values", () => {
  for (const contract of contracts) {
    assert.equal(contract.schema.safeParse(contract.input).success, true, contract.name);
    for (const sort of ["", "YEAR_ASC", "publication_year DESC", "recent; SELECT 1", 1, null, ["recent"], {}]) {
      assert.equal(contract.schema.safeParse({ ...contract.input, sort }).success, false, contract.name);
    }
  }
});
