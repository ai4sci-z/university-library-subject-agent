import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { appRouter } from "../src/api/root.ts";
import {
  RESEARCH_OBJECT_ROUTE_PREFIXES,
  researchObjectAccessManifest
} from "./fixtures/research-object-access-manifest.ts";

const testDirectory = fileURLToPath(new URL("./", import.meta.url));

function currentResearchRoutes() {
  return Object.entries(appRouter._def.procedures)
    .filter(([path]) => RESEARCH_OBJECT_ROUTE_PREFIXES.some((prefix) => path.startsWith(prefix)))
    .sort(([left], [right]) => left.localeCompare(right));
}

test("119 个科研对象 tRPC 叶接口全部登记 ID 入口、能力与 batch 语义", () => {
  const registered = new Map<string, (typeof researchObjectAccessManifest)[number]>();
  for (const route of researchObjectAccessManifest) {
    assert.equal(registered.has(route.path), false, `科研对象权限清单重复登记：${route.path}`);
    registered.set(route.path, route);
    assert.equal(route.batch, "N/A", `${route.path} 必须明确声明不是批量授权接口`);
    assert.equal(new Set(route.objectIds.map((item) => item.field)).size, route.objectIds.length, `${route.path} 重复登记对象 ID 字段`);
    for (const objectId of route.objectIds) {
      assert.equal(objectId.location, "input", `${route.path}.${objectId.field} 的 tRPC ID 入口必须声明为 input`);
      if (objectId.field !== "projectId" && route.capability.startsWith("project:")) {
        assert.ok(objectId.scopedBy, `${route.path}.${objectId.field} 必须声明父级对象约束`);
      }
    }
  }

  const actual = currentResearchRoutes();
  assert.equal(researchObjectAccessManifest.length, 119, "科研对象路由数量变化必须人工审阅权限清单");
  assert.deepEqual(
    actual.map(([path]) => path),
    [...registered.keys()].sort(),
    "新增、删除或改名的科研对象 procedure 必须同步登记；不得静默继承邻近接口权限"
  );

  for (const [path, procedure] of actual) {
    const route = registered.get(path)!;
    assert.equal(procedure._def.type, route.operation, `${path} 的 query/mutation 契约与清单不一致`);
    assert.equal(procedure._def.meta?.access, "authed", `${path} 必须先经过全局登录门禁`);
    assert.ok(procedure._def.middlewares.some((middleware) => middleware.name === "requireAuthenticated"), `${path} 缺少真实登录中间件`);
  }
});

test("现有 MySQL 证据映射只引用直接调用该 procedure 的集成测试", () => {
  let covered = 0;
  const uncovered: string[] = [];
  for (const route of researchObjectAccessManifest) {
    if (route.mysqlEvidence.length === 0) uncovered.push(route.path);
    else covered += 1;
    for (const evidenceFile of route.mysqlEvidence) {
      assert.match(evidenceFile, /\.integration\.test\.ts$/, `${route.path} 的 MySQL 证据必须来自集成测试`);
      const source = readFileSync(`${testDirectory}${evidenceFile}`, "utf8");
      assert.ok(source.includes(route.path), `${evidenceFile} 没有直接调用已映射的 ${route.path}`);
      assert.ok(source.includes("TEST_DATABASE_URL"), `${evidenceFile} 没有隔离 MySQL 门禁`);
      if (evidenceFile === "research-revisions-http.integration.test.ts") {
        assert.ok(source.includes(`get("${route.path}",`) || source.includes(`post("${route.path}",`),
          `${route.path} 的 HTTP 证据必须真正调用 get/post，不能只出现在挂载清单中`);
      }
    }
  }

  assert.equal(covered, 119, "全部叶接口已有直接 MySQL 调用证据；这不代表全部角色、并发撤权和浏览器路径均已验证");
  assert.deepEqual(uncovered, []);
});
