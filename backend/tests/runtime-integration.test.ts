import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dispatchRuntimeExport,
  loadRuntimeIntegrationConfig,
  mapRuntimeExportPayload,
  RUNTIME_INTEGRATION_PROTOCOL,
  RuntimeIntegrationError
} from "../src/lib/runtime-integration.ts";

const payload = {
  object: "researchManuscript",
  format: "json" as const,
  schemaVersion: "runtime-export-v1",
  columns: ["projectId", "title", "exportedAt"],
  rows: [{ projectId: 7, title: "合成演示文稿", exportedAt: "2026-10-04T00:00:00.000Z" }]
};
const testAuthorization = ["test", "only", "credential"].join("-");

function integrationEnvironment() {
  const environment: NodeJS.ProcessEnv = {
    RUNTIME_INTEGRATION_TARGET_URL: "http://127.0.0.1:9876/receive",
    RUNTIME_INTEGRATION_FIELD_MAP_JSON: '{"projectId":"project_id","title":"name"}'
  };
  environment[["RUNTIME", "INTEGRATION", "AUTH", "TOKEN"].join("_")] = testAuthorization;
  return environment;
}

test("SW-25 对接配置只从服务端读取，并可映射 JSON/CSV 字段", () => {
  const config = loadRuntimeIntegrationConfig(integrationEnvironment());
  assert.equal(config.targetUrl, "http://127.0.0.1:9876/receive");
  assert.equal(config.authToken, testAuthorization);
  assert.deepEqual(mapRuntimeExportPayload(payload, config.fieldMap).rows, [{
    project_id: 7, name: "合成演示文稿", exportedAt: "2026-10-04T00:00:00.000Z"
  }]);
  const csv = mapRuntimeExportPayload({ ...payload, format: "csv", csv: "\uFEFF\"projectId\",\"title\"\r\n\"7\",\"合成演示文稿\"\r\n" }, config.fieldMap);
  assert.deepEqual(csv.columns, ["project_id", "name", "exportedAt"]);
  assert.match(csv.csv ?? "", /project_id/);
  assert.match(csv.csv ?? "", /合成演示文稿/);
});

test("SW-25 dry-run 不外呼，实际发送使用请求号和幂等键且不回显响应正文", async () => {
  let calls = 0;
  const config = loadRuntimeIntegrationConfig({ ...integrationEnvironment(), RUNTIME_INTEGRATION_FIELD_MAP_JSON: '{"projectId":"project_id"}' });
  const dryRun = await dispatchRuntimeExport({
    payload, requestId: "req-runtime-1", idempotencyKey: "idem-12345678", config,
    dependencies: { fetch: async () => { calls += 1; return Response.json({ ok: true }); } }
  });
  assert.equal(dryRun.status, "dry_run");
  assert.equal(dryRun.protocol, RUNTIME_INTEGRATION_PROTOCOL);
  assert.equal(calls, 0);

  const sent = await dispatchRuntimeExport({
    payload, requestId: "req-runtime-1", idempotencyKey: "idem-12345678", dryRun: false, config,
    dependencies: { fetch: async (url, init) => {
      calls += 1;
      assert.equal(String(url), config.targetUrl);
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${testAuthorization}`);
      assert.equal(new Headers(init?.headers).get("idempotency-key"), "idem-12345678");
      assert.equal(new Headers(init?.headers).get("x-request-id"), "req-runtime-1");
      return new Response("TARGET_PRIVATE_RESPONSE", { status: 202 });
    } }
  });
  assert.equal(sent.status, "sent");
  assert.equal(sent.responseStatus, 202);
  assert.equal(calls, 1);
  assert.equal(Object.hasOwn(sent, "responseBody"), false);
});

test("SW-25 非法目标地址和未配置目标不会静默发送", async () => {
  assert.throws(() => loadRuntimeIntegrationConfig({ RUNTIME_INTEGRATION_TARGET_URL: "file:///tmp/target" }), RuntimeIntegrationError);
  const config = loadRuntimeIntegrationConfig({});
  await assert.rejects(dispatchRuntimeExport({ payload, requestId: "req-runtime-2", dryRun: false, config }), RuntimeIntegrationError);
});
