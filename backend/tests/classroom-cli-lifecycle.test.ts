import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { runClassroomAcceptance } from "../scripts/classroom-test.js";

type Phase = "fixture-creation" | "first-fetch";
type LifecycleEvent = { type: string; [key: string]: unknown };
type AcceptanceReport = Awaited<ReturnType<typeof runClassroomAcceptance>>;
const cli = fileURLToPath(new URL("../scripts/classroom-test.ts", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));

// Run the actual CLI entry point, including its signal handlers. All external work
// is replaced inside the child; neither a database nor a report file is opened.
const bootstrap = String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const phase = process.env.CLASSROOM_LIFECYCLE_PHASE;
const output = process.env.CLASSROOM_LIFECYCLE_OUTPUT;
let release;
const pendingWork = new Promise(resolve => { release = resolve; });
let interrupted = false;
let fixtureReturned = false;
let cleaned = false;
let pendingServerWrites = 0;
let completedServerWrites = 0;
let reportSent = false;
let cleanupCalls = 0;
const emit = event => process.send(event);
const disconnectWhenFinished = () => {
  if (reportSent && pendingServerWrites === 0 && process.connected) process.disconnect();
};
process.on("message", message => { if (message.type === "release") release(); });

// Observe the production handler without adding a test SIGINT/SIGTERM handler.
// Removing the CLI handlers must still terminate this process and fail the test.
const originalAbort = AbortController.prototype.abort;
AbortController.prototype.abort = function (...args) {
  interrupted = true;
  const result = originalAbort.apply(this, args);
  emit({ type: "interrupted" });
  return result;
};

childProcess.execFile = (command, args, options, callback) => {
  assert.ok(command === "lsof" || command === "ps");
  emit({ type: "process-sample", command });
  if (command === "lsof") assert.deepEqual(args, ["-nP", "-a", "-p", "12345", "-iTCP:8790", "-sTCP:LISTEN", "-t"]);
  else assert.deepEqual(args, ["-p", "12345", "-o", "%cpu=,rss="]);
  queueMicrotask(() => callback(null, { stdout: command === "lsof" ? "12345\n" : "1.0 1024\n" }));
  return {};
};
fs.mkdir = async () => undefined;
fs.writeFile = async (path, content, options) => {
  assert.equal(path, output);
  process.send({ type: "report", report: JSON.parse(String(content)), mode: options.mode }, () => {
    reportSent = true;
    disconnectWhenFinished();
  });
};
syncBuiltinESMExports();

const accounts = Array.from({ length: 80 }, (_, index) => ({
  id: index + 1, username: "fake-lifecycle-" + index, password: "test-only-password"
}));
globalThis.classroomLifecycleFixture = async options => {
  assert.deepEqual(options, { sessions: 80, resourceCount: 100 });
  emit({ type: "fixture-start" });
  if (phase === "fixture-creation") {
    emit({ type: "fixture-pending" });
    await pendingWork;
    await delay(10);
  }
  fixtureReturned = true;
  emit({ type: "fixture-ready" });
  return {
    marker: "fake-lifecycle", accounts, resourceId: 1001,
    resourceIds: Array.from({ length: 100 }, (_, index) => 1001 + index),
    query: "fake-lifecycle", subject: "math", resourceCount: 100, filteredResourceCount: 25,
    verifyAnnotations: async expected => {
      assert.equal(expected.length, 0);
      emit({ type: "verify" });
      return { expected: 0, actual: 0, matched: true };
    },
    cleanup: async () => {
      cleanupCalls++;
      emit({ type: "cleanup", cleanupCalls, fixtureReturned, pendingServerWrites, completedServerWrites });
      cleaned = true;
      return { remainingAccounts: 0, remainingResources: 0, remainingAnnotations: 0 };
    }
  };
};
const fixtureModule = "data:text/javascript," + encodeURIComponent(
  "export const createClassroomFixture = options => globalThis.classroomLifecycleFixture(options);"
);
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./lib/classroom-fixture.js") return { url: fixtureModule, shortCircuit: true };
  if (/mysql2|drizzle-orm|(?:^|\/)env\.[jt]s$|\/db\//.test(specifier)) {
    throw new Error("Lifecycle test must not load database or environment modules");
  }
  return next(specifier, context);
} });

globalThis.fetch = (input, init) => {
  assert.equal(new URL(String(input)).pathname, "/trpc/localAuth.login");
  assert.equal(init.method, "POST");
  const body = JSON.parse(init.body);
  const account = accounts.find(candidate => candidate.username === body.username);
  assert.ok(account);
  assert.ok(init.signal instanceof AbortSignal);
  pendingServerWrites++;
  emit({ type: "fetch-pending", accountId: account.id, startedAfterSignal: interrupted });

  // Model a server-side login/session write that survives a disconnected client.
  // Stagger replies so cleanup must drain the whole batch, including its slowest request.
  const server = (async () => {
    await pendingWork;
    await delay(account.id === 1 ? 40 : 10);
    completedServerWrites++;
    pendingServerWrites--;
    emit({ type: "fetch-completed", accountId: account.id, afterCleanup: cleaned });
    disconnectWhenFinished();
    return Response.json({ result: { data: { token: "fake-token-" + account.id,
      user: { id: account.id, role: "user" } } } }, { headers: { "x-ratelimit-remaining": "99" } });
  })();
  return new Promise((resolve, reject) => {
    const abort = () => {
      emit({ type: "fetch-aborted", accountId: account.id });
      reject(new DOMException("fake client disconnected", "AbortError"));
    };
    if (init.signal.aborted) abort();
    else init.signal.addEventListener("abort", abort, { once: true });
    server.then(response => {
      init.signal.removeEventListener("abort", abort);
      resolve(response);
    }, reject);
  });
};

process.argv = [process.execPath, process.env.CLASSROOM_LIFECYCLE_CLI,
  "--sessions", "80", "--resources", "100", "--rounds", "3", "--pause-ms", "0",
  "--timeout-ms", "5000", "--api-pid", "12345", "--output", output];
await import(pathToFileURL(process.env.CLASSROOM_LIFECYCLE_CLI).href);
`;

async function interruptCli(phase: Phase, signal: "SIGINT" | "SIGTERM") {
  return new Promise<{
    code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; events: LifecycleEvent[];
  }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", bootstrap], {
      cwd: root,
      env: { ...process.env, NODE_OPTIONS: "", TSX_DISABLE_CACHE: "1",
        CLASSROOM_LIFECYCLE_PHASE: phase, CLASSROOM_LIFECYCLE_CLI: cli,
        CLASSROOM_LIFECYCLE_OUTPUT: fileURLToPath(new URL("../../tests/reports/lifecycle-unused.json", import.meta.url)) },
      stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    let stdout = ""; let stderr = ""; let signalSent = false; let timedOut = false;
    const events: LifecycleEvent[] = [];
    const watchdog = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 10_000);
    child.stdout!.on("data", (chunk) => { stdout += chunk; });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    child.on("message", (message) => {
      const event = message as LifecycleEvent;
      events.push(event);
      if (!signalSent && event.type === (phase === "fixture-creation" ? "fixture-pending" : "fetch-pending")) {
        signalSent = child.kill(signal);
      }
      if (event.type === "interrupted") {
        // The OS signal has reached the real CLI handler before delayed work is released.
        if (child.connected) child.send({ type: "release" }, () => undefined);
      }
    });
    child.on("error", (error) => { clearTimeout(watchdog); reject(error); });
    child.on("close", (code, exitSignal) => {
      clearTimeout(watchdog);
      if (timedOut) reject(new Error(`Lifecycle child did not finish: ${JSON.stringify(events)} ${stderr}`));
      else resolve({ code, signal: exitSignal, stdout, stderr, events });
    });
  });
}

test("classroom CLI drains interrupted work, cleans up, records failure and exits normally", async (t) => {
  for (const phase of ["fixture-creation", "first-fetch"] as const) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) await t.test(`${signal} during ${phase}`, { timeout: 15_000 }, async () => {
      const result = await interruptCli(phase, signal);
      assert.equal(result.stderr, "");
      assert.equal(result.signal, null, "The CLI must handle the signal rather than terminate from it");
      assert.equal(result.code, 2);
      const { events } = result;
      const index = (type: string) => events.findIndex((event) => event.type === type);
      const cleanups = events.filter((event) => event.type === "cleanup");
      assert.equal(events.filter((event) => event.type === "interrupted").length, 1);
      assert.equal(cleanups.length, 1);
      assert.equal(cleanups[0]!.cleanupCalls, 1);
      assert.equal(cleanups[0]!.fixtureReturned, true);
      assert.equal(cleanups[0]!.pendingServerWrites, 0);
      assert.ok(index("interrupted") < index("cleanup"));
      assert.ok(index("fixture-ready") < index("cleanup"));
      assert.ok(index("cleanup") < index("report"));
      assert.equal(events.filter((event) => event.type === "fetch-aborted").length, 0);

      const starts = events.filter((event) => event.type === "fetch-pending");
      const completions = events.filter((event) => event.type === "fetch-completed");
      if (phase === "fixture-creation") {
        assert.ok(index("interrupted") < index("fixture-ready"));
        assert.equal(starts.length, 0);
        assert.equal(cleanups[0]!.completedServerWrites, 0);
      } else {
        assert.equal(starts.length, 8, "Cancellation must stop additional login scheduling");
        assert.equal(completions.length, 8);
        assert.equal(cleanups[0]!.completedServerWrites, 8);
        assert.ok(starts.every((event) => event.startedAfterSignal === false));
        assert.ok(completions.every((event) => event.afterCleanup === false));
        for (const completion of completions) {
          assert.ok(events.indexOf(completion) > index("interrupted"));
          assert.ok(events.indexOf(completion) < index("cleanup"));
        }
      }

      const reports = events.filter((event) => event.type === "report");
      assert.equal(reports.length, 1);
      assert.equal(reports[0]!.mode, 0o600);
      const report = reports[0]!.report as AcceptanceReport;
      assert.equal(report.passed, false);
      assert.equal(report.errorCode, "CLASSROOM_INTERRUPTED");
      const clean = { remainingAccounts: 0, remainingResources: 0, remainingAnnotations: 0 };
      assert.deepEqual(report.cleanup, clean);
      assert.equal(report.checks.find((check) => check.name === "fixture-cleanup")?.passed, true);
      assert.equal(report.checks.find((check) => check.name === "execution-completed")?.passed, false);
      assert.equal(report.resourceUsage?.errors, 0);
      assert.ok(report.resourceUsage!.samples.length >= 2);
      if (phase === "fixture-creation") assert.equal(report.scenario, null);
      else {
        assert.equal(report.scenario?.authenticatedSessions, 8);
        assert.equal(report.scenario?.summary.totalRequests, 0);
        assert.equal(report.scenario?.completedRounds, 0);
      }
      const stdout = JSON.parse(result.stdout);
      assert.equal(stdout.passed, false);
      assert.deepEqual(stdout.cleanup, clean);
      assert.doesNotMatch(JSON.stringify(report) + result.stdout, /test-only-password|fake-token-|fake-lifecycle-/);
    });
  }
});
