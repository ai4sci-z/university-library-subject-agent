import { expect, test } from "@playwright/test";

test.use({ timezoneId: "America/Los_Angeles" });

for (const width of [1280, 390, 320]) {
  test(`审计导出日期边界、失败反馈和重试 ${width}px`, async ({ page }, testInfo) => {
    // Only the browser contract is tested here; persistence has a separate MySQL integration test.
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "3", name: "测试管理员", role: "admin" }));
      sessionStorage.setItem("library-subject-agent-token", "test-only-admin-session");
    });
    const lists: Record<string, unknown>[] = [];
    const exports: Record<string, unknown>[] = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let releaseExport = () => {};
    const exportGate = new Promise<void>((resolve) => { releaseExport = resolve; });
    await page.route("**/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      const paths = decodeURIComponent(url.pathname.split("/trpc/")[1]).split(",");
      const inputs = JSON.parse(url.searchParams.get("input") ?? "{}");
      const results = [];
      for (const [index, path] of paths.entries()) {
        const input = inputs[index] ?? {};
        if (path === "audit.export") {
          exports.push(input);
          if (exports.length === 1) {
            await exportGate;
            results.push({ error: { message: "test unavailable", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path } } });
          } else results.push({ result: { data: '\uFEFF"时间"\r\n"2026-09-13T16:00:00.000Z"\r\n' } });
          continue;
        }
        if (path === "audit.list") lists.push(input);
        const data = path === "auth.oauthMe" ? { user: null }
          : path === "localAuth.currentUser" ? { id: 3, name: "测试管理员", role: "admin" }
          : path === "audit.list" ? { items: [{ id: 1, actorId: 3, actorRole: "admin", action: "resource.create", targetType: "resource", targetId: "1", outcome: "success", createdAt: "2026-09-13T16:00:00Z", requestId: "test-request" }], total: 1, page: 1, pageSize: 30, retentionPolicy: { effectiveDays: 180, minimumDays: 180, source: "default", storage: "audit_logs", cleanupEnabled: false, enforcement: "configuration_only" } }
          : { items: [], total: 0, page: 1, pageSize: 30 };
        results.push({ result: { data } });
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
    });
    await page.goto("/admin/audit");
    await page.getByLabel("操作者用户 ID").fill("3");
    await expect.poll(() => lists.at(-1)?.actorId).toBe(3);
    await page.getByLabel("开始日期").fill("2026-09-14");
    await page.getByLabel("结束日期").fill("2026-09-14");
    await expect.poll(() => lists.at(-1)?.to).toBe("2026-09-14T23:59:59.999+08:00");
    expect(lists.at(-1)?.from).toBe("2026-09-14T00:00:00.000+08:00");
    await expect(page.getByRole("cell", { name: "2026/9/14 00:00:00", exact: true })).toBeVisible();
    const exportButton = page.getByRole("button", { name: "导出 CSV", exact: true });
    await exportButton.click();
    await expect(page.getByRole("button", { name: "导出中…" })).toBeDisabled();
    releaseExport();
    await expect(page.getByRole("alert")).toContainText("导出失败，请稍后重试");
    await expect(exportButton).toBeEnabled();
    const download = page.waitForEvent("download");
    await exportButton.click();
    expect((await download).suggestedFilename()).toBe("audit-log.csv");
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(exports[0]).toEqual(exports[1]);
    expect(exports[0].from).toBe(lists.at(-1)?.from);
    expect(exports[0].to).toBe(lists.at(-1)?.to);
    const buttonBox = await exportButton.boundingBox();
    expect(buttonBox?.height).toBe(40);
    await page.screenshot({ path: testInfo.outputPath("audit-export-success.png"), fullPage: true });
    await page.getByLabel("开始日期").fill("2026-09-15");
    await expect(page.getByRole("alert")).toContainText("结束日期不能早于开始日期");
    await expect(exportButton).toBeDisabled();
    await expect(page.getByRole("button", { name: "刷新结果" })).toBeDisabled();
    expect(exports).toHaveLength(2);
    expect(lists.some((input) => input.from && input.to && String(input.from) > String(input.to))).toBe(false);
    await expect(page.getByText("暂无符合条件的审计事件。")).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath("audit-export.png"), fullPage: true });
  });
}
