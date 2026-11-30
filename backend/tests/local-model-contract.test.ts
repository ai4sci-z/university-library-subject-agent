import assert from "node:assert/strict";
import { test } from "node:test";
import { runLocalModelContractTest } from "../scripts/local-model-contract-test.ts";

test("本机 HTTP 模型适配验证成功流、断流、空正文、鉴权失败并恢复环境", async () => {
  const before = { ...process.env };
  try {
    const result = await runLocalModelContractTest();
    assert.equal(result.ok, true);
    assert.equal(result.simulatedModel, true);
    assert.equal(result.hardwareValidated, false);
    assert.equal(result.verifiedRequests, 4);
  } finally {
    const unchanged = Object.keys(process.env).length === Object.keys(before).length
      && Object.entries(before).every(([name, value]) => process.env[name] === value);
    assert.equal(unchanged, true, "冒烟测试必须恢复环境；断言不输出任何环境变量值");
  }
});
