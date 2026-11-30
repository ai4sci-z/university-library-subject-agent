import { defineConfig } from "@playwright/test";

const choices = [
  { name: "chromium", use: { browserName: "chromium" as const } },
  { name: "firefox", use: { browserName: "firefox" as const } },
  { name: "webkit", use: { browserName: "webkit" as const } },
  { name: "chrome", use: { browserName: "chromium" as const, channel: "chrome" } },
  { name: "msedge", use: { browserName: "chromium" as const, channel: "msedge" } }
];
const selected = (process.env.COMPATIBILITY_PROJECTS ?? "").split(",").filter(Boolean);
if (selected.some(name => !choices.some(choice => choice.name === name))) throw new Error("Unknown compatibility project");

export default defineConfig({
  testDir: "./e2e", testMatch: "browser-compatibility-real.spec.ts", retries: 0, workers: 1,
  timeout: 150_000, expect: { timeout: 15_000 }, forbidOnly: true,
  // Missing engines are reported by the runner, never converted to passing skipped tests.
  projects: choices.filter(choice => selected.includes(choice.name)),
  use: { baseURL: "http://127.0.0.1:5192", viewport: { width: 1280, height: 800 }, locale: "zh-CN",
    serviceWorkers: "block", storageState: { cookies: [], origins: [] },
    trace: "off", video: "off", screenshot: "off", acceptDownloads: true,
    actionTimeout: 15_000, navigationTimeout: 30_000 },
  reporter: [["../scripts/run-browser-compatibility.mjs"]]
});
