import assert from "node:assert/strict";
import { test } from "node:test";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { env } from "../src/env.ts";
import { publicProcedure, router } from "../src/trpc.ts";
import { ResearchPlanContentUnavailableError } from "../src/lib/research-plan-errors.ts";

test("HTTP errors distinguish withdrawn plan content without exposing causes or changing ordinary conflicts", async (t) => {
  const previous = env.NODE_ENV;
  env.NODE_ENV = "production";
  t.after(() => { env.NODE_ENV = previous; });
  const cases = [
    { code: "CONFLICT" as const, cause: new ResearchPlanContentUnavailableError(), reason: "research_plan_content_unavailable", status: 409 },
    { code: "CONFLICT" as const, cause: new Error("private fixture details"), reason: undefined, status: 409 },
    { code: "INTERNAL_SERVER_ERROR" as const, cause: new ResearchPlanContentUnavailableError(), reason: undefined, status: 500 }
  ];
  for (const scenario of cases) {
    const api = router({ read: publicProcedure.query(() => {
      throw new TRPCError({ code: scenario.code, message: "Plan response unavailable", cause: scenario.cause });
    }) });
    const response = await fetchRequestHandler({ endpoint: "/trpc", router: api,
      createContext: async () => ({ user: null }), req: new Request("http://127.0.0.1/trpc/read") });
    const text = await response.text();
    const body = JSON.parse(text);
    assert.equal(response.status, scenario.status);
    assert.equal(body.error.data.businessReason, scenario.reason);
    assert.equal(body.error.data.stack, undefined);
    assert.equal(text.includes(scenario.cause.message), false);
    assert.equal(body.error.message, scenario.status === 500 ? "服务繁忙，请稍后重试。" : "Plan response unavailable");
  }
});
