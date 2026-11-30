import assert from "node:assert/strict";
import { test } from "node:test";
import { appRouter } from "../src/api/root.ts";
import type { Context, ProcedureAccessTier, UserRole } from "../src/trpc.ts";

const GLOBAL_GUARDS = new Set(["requireAuthenticated", "requireExpert", "requireAdmin"]);

type MatrixSubject = "anonymous" | UserRole;

function contextFor(subject: MatrixSubject): Context {
  if (subject === "anonymous") {
    return { user: null, authMethod: null, requestId: "access-matrix-anonymous" };
  }
  return {
    user: { id: subject === "admin" ? 3 : subject === "expert" ? 2 : 1, name: subject, role: subject },
    authMethod: "local",
    requestId: `access-matrix-${subject}`
  };
}

function expectedDenial(tier: ProcedureAccessTier, subject: MatrixSubject): "UNAUTHORIZED" | "FORBIDDEN" | null {
  if (tier === "public") return null;
  if (subject === "anonymous") return "UNAUTHORIZED";
  if (tier === "admin" && subject !== "admin") return "FORBIDDEN";
  if (tier === "expert" && subject !== "expert" && subject !== "admin") return "FORBIDDEN";
  return null;
}

/**
 * 只执行 procedure 上真实挂载的全局角色中间件，并在输入解析器/业务 resolver
 * 之前停止。这样矩阵能验证实际门禁代码，又不会因遍历写接口而产生副作用。
 */
async function runGlobalGuards(path: string, procedure: (typeof appRouter._def.procedures)[string], initialContext: Context) {
  let context = initialContext;
  const guards = procedure._def.middlewares.filter((middleware) => GLOBAL_GUARDS.has(middleware.name));

  for (const guard of guards) {
    let calledNext = false;
    let nextContext = context;
    await guard({
      ctx: context,
      type: "query",
      path,
      input: undefined,
      getRawInput: async () => undefined,
      meta: procedure._def.meta,
      signal: undefined,
      next: async (options?: { ctx?: Context }) => {
        calledNext = true;
        nextContext = options?.ctx ?? context;
        return { marker: "global-guard-stopped-before-resolver" };
      }
    } as never);
    assert.equal(calledNext, true, `${path} 的 ${guard.name} 未拒绝请求却没有继续中间件链`);
    context = nextContext;
  }
}

test("296 个 tRPC 叶接口的匿名/用户/专家/管理员全局角色矩阵符合 401/403 契约", async () => {
  const subjects: readonly MatrixSubject[] = ["anonymous", "user", "expert", "admin"];
  const procedures = Object.entries(appRouter._def.procedures);
  assert.equal(procedures.length, 296, "接口数量变化必须同步审阅全局角色矩阵");

  let combinations = 0;
  for (const [path, procedure] of procedures) {
    const tier = procedure._def.meta?.access;
    assert.ok(tier, `${path} 缺少权限层级元数据`);

    for (const subject of subjects) {
      combinations += 1;
      const expected = expectedDenial(tier, subject);
      try {
        await runGlobalGuards(path, procedure, contextFor(subject));
        assert.equal(expected, null, `${path} 错误放行 ${subject}，预期 ${expected}`);
      } catch (error) {
        if (!expected) throw new Error(`${path} 错误拒绝 ${subject}`, { cause: error });
        assert.equal((error as { code?: string }).code, expected, `${path} 对 ${subject} 的拒绝语义错误`);
      }
    }
  }

  assert.equal(combinations, 1184);
});
