import assert from "node:assert/strict";
import { test } from "node:test";
import { getAuditRetentionPolicy } from "../src/api/audit.ts";

test("SW15 留存策略默认不少于180天且不主动删除日志", () => {
  assert.deepEqual(getAuditRetentionPolicy({}), {
    effectiveDays: 180,
    minimumDays: 180,
    source: "default",
    storage: "audit_logs",
    cleanupEnabled: false,
    enforcement: "configuration_only"
  });
});

test("SW15 只接受180至3650天的环境配置，非法值回退默认策略", () => {
  assert.equal(getAuditRetentionPolicy({ AUDIT_LOG_RETENTION_DAYS: "365" }).effectiveDays, 365);
  assert.equal(getAuditRetentionPolicy({ AUDIT_LOG_RETENTION_DAYS: "179" }).effectiveDays, 180);
  assert.equal(getAuditRetentionPolicy({ AUDIT_LOG_RETENTION_DAYS: "not-a-number" }).effectiveDays, 180);
  assert.equal(getAuditRetentionPolicy({ AUDIT_LOG_RETENTION_DAYS: "3651" }).effectiveDays, 180);
});
