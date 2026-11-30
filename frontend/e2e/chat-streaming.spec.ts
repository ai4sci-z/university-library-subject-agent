import { expect, test } from "@playwright/test";

// 本文件用浏览器内可控 SSE 验证前端的流消费、续传按钮和草稿替换交互；它不是后端
// 幂等性证据。真实 JWT + Hono + 供应商协议适配器 + MySQL 的断流副作用由
// backend/tests/chat-stream-recovery.integration.test.ts 独立验收。

test("模型首段到达后立即显示，不等待换行、2048 字或整流结束", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900002", name: "流式测试", role: "user" }));
    window.sessionStorage.setItem("library-subject-agent-token", "stream-test-token");

    const nativeFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/chat/stream")) return nativeFetch(input, init);

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: status\ndata: {"stage":"正在连接测试模型…"}\n\n'));
          window.setTimeout(() => {
            // 故意没有换行且远小于 2048 字；旧服务端缓冲策略不会及时发出这一段。
            controller.enqueue(encoder.encode('event: delta\ndata: {"text":"第一段已出现"}\n\n'));
          }, 120);
          window.setTimeout(() => {
            controller.enqueue(encoder.encode('event: delta\ndata: {"text":"，第二段完成。"}\n\nevent: replace\ndata: {"text":"第一段已出现，第二段完成。"}\n\nevent: done\ndata: {"citations":[]}\n\n'));
            controller.close();
          }, 1_200);
        }
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof window.fetch;
  });

  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("验证真正的流式显示");
  await page.locator(".send-btn").click();

  await expect(page.getByText("第一段已出现", { exact: true })).toBeVisible({ timeout: 800 });
  await expect(page.getByText("第一段已出现，第二段完成。", { exact: true })).toBeVisible({ timeout: 2_000 });
});

test("初始模型服从服务端权威默认值，不把列表首项或失效恢复值当默认", async ({ page }) => {
  let requestedModelId: string | undefined;
  await page.addInitScript(() => {
    const user = { id: "900006", name: "默认模型测试", role: "user" };
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify(user));
    window.sessionStorage.setItem("library-subject-agent-token", "default-model-test-token");
    window.sessionStorage.setItem("library-subject-agent-chat", JSON.stringify({
      userId: user.id,
      sessionId: "chat-default-model-test",
      messages: [],
      selectedTool: "",
      modelId: "removed-model",
      mode: "通用版",
      subject: "计算机科学"
    }));
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const values = procedures.map((procedure) => {
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900006, name: "默认模型测试", role: "user" };
      if (procedure === "chat.models") return {
        models: [
          { id: "customer-openai", label: "手选模型", hint: "仅供明确点选", group: "自定义", available: true },
          { id: "deepseek-v4-flash", label: "DeepSeek-V4-Flash", hint: "服务端默认", group: "DeepSeek", available: true }
        ],
        plannedModels: [],
        defaultModelId: "deepseek-v4-flash"
      };
      return null;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(values.map((data) => ({ result: { data } })))
    });
  });
  await page.route("**/api/chat/stream", async (route) => {
    requestedModelId = (route.request().postDataJSON() as { modelId?: string }).modelId;
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: 'event: delta\ndata: {"text":"默认模型已生效。"}\n\nevent: done\ndata: {"citations":[]}\n\n'
    });
  });

  await page.goto("/chat");
  await expect(page.locator(".model-trigger")).toContainText("DeepSeek-V4-Flash");
  await page.getByPlaceholder("请输入你的学术问题…").fill("验证默认模型");
  await page.locator(".send-btn").click();
  await expect(page.getByText("默认模型已生效。", { exact: true })).toBeVisible();
  expect(requestedModelId).toBe("deepseek-v4-flash");
});

test("连接无 done 提前结束后使用同一请求号自动续传且不重复问题", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900002", name: "续传测试", role: "user" }));
    window.sessionStorage.setItem("library-subject-agent-token", "stream-recovery-token");
    window.sessionStorage.setItem("stream-recovery-attempt", "0");

    const nativeFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/chat/stream")) return nativeFetch(input, init);
      const attempt = Number(window.sessionStorage.getItem("stream-recovery-attempt") ?? "0") + 1;
      window.sessionStorage.setItem("stream-recovery-attempt", String(attempt));
      const body = JSON.parse(String(init?.body ?? "{}")) as { requestId?: string };
      const ids = JSON.parse(window.sessionStorage.getItem("stream-recovery-ids") ?? "[]") as string[];
      ids.push(body.requestId ?? "");
      window.sessionStorage.setItem("stream-recovery-ids", JSON.stringify(ids));
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (attempt === 1) {
            controller.enqueue(encoder.encode('event: delta\ndata: {"text":"已经生成的局部内容"}\n\n'));
            controller.close(); // 故意 clean EOF 且没有 done；旧前端会误判为成功
            return;
          }
          controller.enqueue(encoder.encode('event: status\ndata: {"stage":"连接已恢复"}\n\n'));
          controller.enqueue(encoder.encode('event: replace\ndata: {"text":"这是恢复后的完整回答。"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"citations":[],"recovered":true}\n\n'));
          controller.close();
        }
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof window.fetch;
  });

  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("请验证中断续传");
  await page.locator(".send-btn").click();

  await expect(page.getByText("这是恢复后的完整回答。", { exact: true })).toBeVisible({ timeout: 4_000 });
  await expect(page.locator(".chat-message.user")).toHaveCount(1);
  const requestIds = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("stream-recovery-ids") ?? "[]") as string[]);
  expect(requestIds).toHaveLength(2);
  expect(requestIds[0]).toBeTruthy();
  expect(requestIds[1]).toBe(requestIds[0]);
  expect(await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("library-subject-agent-chat") ?? "{}").pending ?? null)).toBeNull();
});

test("业务额度 429 是明确终态，不自动重试也不留下恢复任务", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900003", name: "额度测试", role: "user" }));
    window.sessionStorage.setItem("library-subject-agent-token", "quota-test-token");
    window.sessionStorage.setItem("quota-request-count", "0");
    const nativeFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/chat/stream")) return nativeFetch(input, init);
      const count = Number(window.sessionStorage.getItem("quota-request-count") ?? "0") + 1;
      window.sessionStorage.setItem("quota-request-count", String(count));
      return Promise.resolve(new Response(JSON.stringify({
        ok: false,
        message: "今日提问次数已达上限，请明日再试。",
        retryable: false,
        category: "quota"
      }), { status: 429, headers: { "content-type": "application/json" } }));
    }) as typeof window.fetch;
  });

  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("验证额度终态");
  await page.locator(".send-btn").click();

  await expect(page.getByText("今日提问次数已达上限，请明日再试。", { exact: true })).toBeVisible();
  await expect(page.locator(".send-btn")).toBeEnabled();
  await expect(page.getByRole("button", { name: "继续未完成回答" })).toHaveCount(0);
  expect(await page.evaluate(() => window.sessionStorage.getItem("quota-request-count"))).toBe("1");
  expect(await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("library-subject-agent-chat") ?? "{}").pending ?? null)).toBeNull();
});

test("连续中途断流进入可恢复终态，手动续传用同一请求号且不拼接重复草稿", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900004", name: "断流测试", role: "user" }));
    window.sessionStorage.setItem("library-subject-agent-token", "interruption-test-token");
    window.sessionStorage.setItem("interruption-attempt", "0");
    (window as typeof window & { __CHAT_STREAM_RETRY_DELAYS__?: number[] }).__CHAT_STREAM_RETRY_DELAYS__ = [10, 15, 20, 25, 30];
    const nativeFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/chat/stream")) return nativeFetch(input, init);
      const attempt = Number(window.sessionStorage.getItem("interruption-attempt") ?? "0") + 1;
      window.sessionStorage.setItem("interruption-attempt", String(attempt));
      const body = JSON.parse(String(init?.body ?? "{}")) as { requestId?: string };
      const ids = JSON.parse(window.sessionStorage.getItem("interruption-ids") ?? "[]") as string[];
      ids.push(body.requestId ?? "");
      window.sessionStorage.setItem("interruption-ids", JSON.stringify(ids));
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (attempt <= 5) {
            controller.enqueue(encoder.encode(`event: delta\ndata: {"text":"第${attempt}次草稿"}\n\n`));
            controller.enqueue(encoder.encode('event: error\ndata: {"message":"上游连接中断，正在恢复。","retryable":true,"category":"network"}\n\n'));
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode('event: delta\ndata: {"text":"恢复后的"}\n\n'));
          controller.enqueue(encoder.encode('event: delta\ndata: {"text":"唯一完整回答。"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"citations":[],"recovered":true}\n\n'));
          controller.close();
        }
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof window.fetch;
  });

  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("验证连续中途断流");
  await page.locator(".send-btn").click();
  const recovery = page.getByRole("status", { name: "回答恢复状态" });
  await expect(recovery).toContainText("未完成");
  await recovery.getByRole("button", { name: "继续未完成回答" }).click();
  await expect(page.getByText("恢复后的唯一完整回答。", { exact: true })).toBeVisible();
  await expect(page.locator(".chat-message.user")).toHaveCount(1);
  await expect(page.locator(".chat-message.assistant")).toHaveCount(1);
  await expect(page.locator(".chat-message.assistant")).not.toContainText("第5次草稿恢复后的");
  const ids = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("interruption-ids") ?? "[]") as string[]);
  expect(new Set(ids).size).toBe(1);
  expect(ids).toHaveLength(6);
});

test("上游 429、5xx 与超时按同一请求号依次恢复且只产生一条完整回答", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900005", name: "故障矩阵测试", role: "user" }));
    window.sessionStorage.setItem("library-subject-agent-token", "failure-matrix-token");
    window.sessionStorage.setItem("failure-matrix-attempt", "0");
    (window as typeof window & { __CHAT_STREAM_RETRY_DELAYS__?: number[] }).__CHAT_STREAM_RETRY_DELAYS__ = [10, 15, 20, 25, 30];
    const nativeFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/chat/stream")) return nativeFetch(input, init);
      const attempt = Number(window.sessionStorage.getItem("failure-matrix-attempt") ?? "0") + 1;
      window.sessionStorage.setItem("failure-matrix-attempt", String(attempt));
      const requestId = (JSON.parse(String(init?.body ?? "{}")) as { requestId?: string }).requestId ?? "";
      const ids = JSON.parse(window.sessionStorage.getItem("failure-matrix-ids") ?? "[]") as string[];
      ids.push(requestId);
      window.sessionStorage.setItem("failure-matrix-ids", JSON.stringify(ids));
      if (attempt === 1) return Promise.resolve(new Response(JSON.stringify({
        message: "上游限流，正在按要求等待后恢复。", retryable: true, category: "rate_limit", retryAfterMs: 10
      }), { status: 429, headers: { "content-type": "application/json" } }));
      if (attempt === 2) return Promise.resolve(new Response(JSON.stringify({
        message: "上游服务暂时不可用，正在切换恢复。", retryable: true, category: "server_error"
      }), { status: 503, headers: { "content-type": "application/json" } }));
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (attempt === 3) {
            controller.enqueue(encoder.encode('event: error\ndata: {"message":"本次流空闲超时，正在恢复。","retryable":true,"category":"timeout"}\n\n'));
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode('event: delta\ndata: {"text":"故障矩阵恢复完成。"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"citations":[],"recovered":true}\n\n'));
          controller.close();
        }
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof window.fetch;
  });

  await page.goto("/chat");
  await page.getByPlaceholder("请输入你的学术问题…").fill("验证 429、5xx 与超时恢复");
  await page.locator(".send-btn").click();
  await expect(page.getByText("故障矩阵恢复完成。", { exact: true })).toBeVisible();
  await expect(page.locator(".chat-message.user")).toHaveCount(1);
  await expect(page.locator(".chat-message.assistant")).toHaveCount(1);
  const ids = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("failure-matrix-ids") ?? "[]") as string[]);
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(1);
  expect(await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("library-subject-agent-chat") ?? "{}").pending ?? null)).toBeNull();
});
