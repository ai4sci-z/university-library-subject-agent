import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

// Preparation is read-only until the coordinator explicitly authorizes execution and hands
// over the migrated MySQL 3307 fixture (Cicero -> Beauvoir -> this runner).
// Inject the existing dedicated DATABASE_URL without putting its credentials on the CLI.
// node scripts/run-research-global-replacement-browser.mjs --mysql-3307-handed-over [qa/evidence/directory]
// The flag acknowledges a handover, not a lock or permission to preempt another thread.
// No migrations, containers, daily services or Euclid's 5192 server are managed here.
const counters = ['completedRuns', 'appendPreviews', 'replacementPreviews', 'rejectedCandidates',
  'approvedAppends', 'approvedReplacements', 'rerunNodes', 'reviewApprovals', 'pauseCommands',
  'resumeCommands', 'modelCalls', 'inputTokens', 'outputTokens', 'costMicros', 'externalRequests', 'pageErrors', 'refreshes', 'completedSteps'];
const checks = ['fixtureCleaned', 'previewPersisted', 'rejectionPreservedBinding', 'replacementPersisted',
  'completedPersisted', 'oldTargetUnavailable', 'beforeAfterVerified', 'oldOutputsPreserved',
  'oldPlanPreserved', 'attemptsInherited', 'budgetPreserved', 'manuscriptUnchanged', 'explicitResume', 'noOverflow'];
const expectedCounts = { completedRuns: 1, appendPreviews: 1, replacementPreviews: 2, rejectedCandidates: 1,
  approvedAppends: 1, approvedReplacements: 1, rerunNodes: 4, reviewApprovals: 1, pauseCommands: 1,
  resumeCommands: 1, modelCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, externalRequests: 0,
  pageErrors: 0, refreshes: 4, completedSteps: 14 };
const locatorLabels = {
  replacementTarget: '待纠正的全局约束', beforeConstraint: '纠正前约束', afterConstraint: '纠正后约束',
  selectedConstraint: '所选约束原文', replacementMode: '纠正全局约束', previewButton: '生成影响预览',
  approveButton: '批准影响范围', rejectButton: '拒绝本次修订', resumeButton: '恢复任务',
  reviewButton: '批准并继续复核', pausedHeading: '已暂停', completedHeading: '已完成'
};
const integer = value => Number.isSafeInteger(value) && value >= 0;
function safeSummary(value) {
  if (!value || ![1280, 390].includes(value.width) || !counters.every(key => integer(value[key]))
    || !checks.every(key => typeof value[key] === 'boolean')) return null;
  return Object.fromEntries(['width', ...counters, ...checks].map(key => [key, value[key]]));
}

export default class SafeReporter {
  tests = [];
  errorCount = 0;
  printsToStdio() { return true; }
  onStdOut() {}
  onStdErr() {}
  onError() { this.errorCount += 1; }
  onTestEnd(test, result) {
    const failure = result.errors[0];
    const sourceLine = (failure?.stack ?? '').match(/research-global-replacement-real\.spec\.ts:(\d+):\d+/);
    const lastPhase = Number(test.annotations.filter(item => item.type === 'replacement-phase').at(-1)?.description ?? 0);
    const entry = { passed: result.status === 'passed', skipped: result.status === 'skipped',
      timedOut: result.status === 'timedOut', errorCount: result.errors.length, durationMs: Math.round(result.duration),
      summaryPresent: false, failureLine: sourceLine ? Number(sourceLine[1]) : 0,
      phaseId: integer(lastPhase) && lastPhase <= 14 ? lastPhase : 0,
      locators: Object.fromEntries(Object.entries(locatorLabels).map(([key, label]) => [key, (failure?.message ?? '').includes(label)])) };
    const annotation = test.annotations.find(item => item.type === 'global-replacement-summary');
    if (annotation) {
      try {
        const summary = safeSummary(JSON.parse(annotation.description));
        if (summary) { entry.summaryPresent = true; entry.replacement = summary; }
      } catch { /* Only allowlisted counts and booleans reach the parent. */ }
    }
    this.tests.push(entry);
  }
  onEnd(result) {
    process.stdout.write(JSON.stringify({ passed: result.status === 'passed', errorCount: this.errorCount, tests: this.tests }));
  }
}

function safeReport(value) {
  if (!value || typeof value.passed !== 'boolean' || !integer(value.errorCount)
    || !Array.isArray(value.tests) || value.tests.length > 2) throw Error();
  const tests = value.tests.map(item => {
    if (!item || !['passed', 'skipped', 'timedOut', 'summaryPresent'].every(key => typeof item[key] === 'boolean')
      || !['errorCount', 'durationMs', 'failureLine', 'phaseId'].every(key => integer(item[key]))
      || item.phaseId > 14 || !item.locators || !Object.keys(locatorLabels).every(key => typeof item.locators[key] === 'boolean')) throw Error();
    const entry = Object.fromEntries(['passed', 'skipped', 'timedOut', 'summaryPresent', 'errorCount', 'durationMs', 'failureLine', 'phaseId']
      .map(key => [key, item[key]]));
    entry.locators = Object.fromEntries(Object.keys(locatorLabels).map(key => [key, item.locators[key]]));
    if (item.summaryPresent) {
      const summary = safeSummary(item.replacement);
      if (!summary) throw Error();
      entry.replacement = summary;
    }
    return entry;
  });
  return { passed: value.passed, errorCount: value.errorCount, tests };
}

function dedicatedDatabase(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'mysql:' && url.hostname === '127.0.0.1' && url.port === '3307'
      && url.pathname === '/subject_agent_test' && url.username === 'subject_agent' && !url.search && !url.hash;
  } catch { return false; }
}

async function main() {
  // Gate before filesystem mutations, port probes, database connections or child processes.
  if (process.argv[2] !== '--mysql-3307-handed-over' || !dedicatedDatabase(process.env.DATABASE_URL)) throw Error();
  const root = resolve(import.meta.dirname, '..');
  const output = process.argv[3] ?? 'qa/evidence/research-global-replacement-20260919/browser';
  if (process.argv.length > 4 || !/^qa\/evidence\/(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(output)) throw Error();
  let evidence = root;
  for (const part of output.split('/')) {
    evidence = join(evidence, part);
    if (!existsSync(evidence)) mkdirSync(evidence, { mode: 0o700 });
    if (lstatSync(evidence).isSymbolicLink() || !lstatSync(evidence).isDirectory()) throw Error();
  }
  evidence = mkdtempSync(join(evidence, 'run-'));
  const scratch = mkdtempSync(join(tmpdir(), 'research-global-replacement-browser-'));
  const testOutput = join(scratch, 'playwright');
  mkdirSync(testOutput, { mode: 0o700 });
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL'].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const children = [], controller = new AbortController();
  const signal = controller.signal;
  const summary = { passed: false, handoverAcknowledged: true, environmentReady: false,
    portsAvailable: false, databaseReady: false, servicesReady: false, testsFinished: false,
    servicesCleaned: false, scratchCleaned: false, interrupted: false,
    apiExternalRequests: 0, frontendExternalRequests: 0, screenshotCount: 0, exitCode: 1 };
  let report = null;
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const groupSignal = (entry, value) => {
    if (!entry.child.pid) return false;
    try { process.kill(-entry.child.pid, value); return true; } catch { return false; }
  };
  const launch = (args, cwd, counter, capture = false) => {
    signal.throwIfAborted();
    const child = spawn(process.execPath, args, { cwd: join(root, cwd), env, detached: true,
      stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore', 'ipc'] });
    const entry = { child, exited: false, output: '', overflow: false }; children.push(entry);
    entry.done = new Promise(ok => {
      child.once('error', () => { entry.exited = true; ok(1); });
      child.once('close', value => { entry.exited = true; ok(value ?? 1); });
    });
    child.on('message', message => {
      if (counter && message?.blockedConnection === true) summary[counter] += 1;
    });
    child.stdout?.on('data', data => {
      if (entry.output.length + data.length > 100_000) entry.overflow = true;
      else entry.output += data.toString();
    });
    return entry;
  };
  const writeSummary = () => writeFileSync(join(evidence, 'summary.json'), JSON.stringify({ ...summary,
    ...(report ? { report } : {}) }, null, 2), { mode: 0o600 });
  try {
    // Remove inherited credentials and shadow .env keys before backend import. Values are
    // never copied into evidence, stdout, CLI arguments or the browser's VITE_* namespace.
    for (const dir of ['', 'backend', 'frontend']) for (const file of readdirSync(join(root, dir))) {
      if (/^\.env(?:\..+)?$/.test(file)) {
        for (const key of Object.keys(parseEnv(readFileSync(join(root, dir, file), 'utf8')))) env[key] = '';
      }
    }
    Object.assign(env, {
      NODE_ENV: 'test', NODE_OPTIONS: '', PORT: '8790',
      CORS_ORIGIN: 'http://127.0.0.1:5190', FRONTEND_URL: 'http://127.0.0.1:5190',
      OAUTH_ENABLED: 'false', OAUTH_PROVIDER_NAME: 'Kimi', OAUTH_SCOPES: 'openid profile email', REDIS_URL: '',
      RESEARCH_PLANNER_MODE: 'deterministic', RESEARCH_EXECUTOR_MODE: 'deterministic', RESEARCH_EXECUTOR_MODEL_ID: '',
      RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: '4096', RESEARCH_EXECUTOR_TIMEOUT_MS: '2000',
      RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: '0', RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: '0',
      LLM_API_KEY: '', LLM_BASE_URL: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '',
      CUSTOM_LLM_API_KEY: '', CUSTOM_LLM_BASE_URL: '', CUSTOM_LLM_MODEL: '',
      VITE_API_URL: 'http://127.0.0.1:8790/trpc', VITE_BUILD_BASE: '/',
      E2E_BASE_URL: 'http://127.0.0.1:5190', E2E_API_ORIGIN: 'http://127.0.0.1:8790',
      E2E_RESEARCH_GLOBAL_REPLACEMENT: '1', E2E_MYSQL_3307_HANDED_OVER: '1', PLAYWRIGHT_NO_COPY_PROMPT: '1',
      E2E_REPLACEMENT_VITE_CACHE: join(scratch, 'vite-cache'),
      DATABASE_URL: process.env.DATABASE_URL
    });
    env.JWT_SECRET = randomBytes(48).toString('hex');
    env.DEEPSEEK_USER_SCOPE_SECRET = randomBytes(48).toString('hex');
    summary.environmentReady = true;
    for (const port of [8790, 5190]) {
      signal.throwIfAborted();
      const probe = createServer();
      await new Promise((ok, fail) => {
        probe.once('error', fail); probe.listen(port, '127.0.0.1', ok);
      });
      await new Promise((ok, fail) => probe.close(error => error ? fail(error) : ok()));
    }
    summary.portsAvailable = true;
    const require = createRequire(join(root, 'backend/package.json'));
    const mysql = require('mysql2/promise');
    const connection = await mysql.createConnection({ uri: env.DATABASE_URL, connectTimeout: 3000 });
    try {
      // A recovering API must never resume an unrelated run. The handover must include
      // a quiescent dedicated fixture and the already-applied replacement migration.
      const [rows] = await connection.query({
        sql: "SELECT COUNT(*) AS activeRuns FROM agent_runs WHERE status NOT IN ('completed','failed','cancelled','partial') OR lease_owner IS NOT NULL",
        timeout: 5000
      });
      if (Number(rows[0]?.activeRuns) !== 0) throw Error();
      await connection.query({ sql: 'SELECT operation, replaces_replan_id, replaces_constraint_hash FROM agent_run_replans LIMIT 0', timeout: 5000 });
      const [constraints] = await connection.query({
        sql: "SELECT COUNT(*) AS foreignKeys FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'agent_run_replans' AND CONSTRAINT_NAME = 'agent_run_replans_replaces_fk' AND REFERENCED_TABLE_NAME = 'agent_run_replans' AND DELETE_RULE = 'RESTRICT'",
        timeout: 5000
      });
      if (Number(constraints[0]?.foreignKeys) !== 1) throw Error();
    } finally { await connection.end(); }
    summary.databaseReady = true;
    const guard = `
      import { Server, Socket } from 'node:net';
      const deny = () => {
        process.send?.({ blockedConnection: true });
        throw Error('Dedicated fixture connection blocked.');
      };
      const listen = Server.prototype.listen;
      Server.prototype.listen = function(...args) {
        const requested = args[0];
        const port = typeof requested === 'object' ? requested?.port : requested;
        if (Number(port) !== FIXTURE_PORT) return deny();
        const callback = typeof args.at(-1) === 'function' ? args.at(-1) : undefined;
        return listen.call(this, { ...(typeof requested === 'object' ? requested : {}),
          port: FIXTURE_PORT, host: '127.0.0.1' }, callback);
      };
      const connect = Socket.prototype.connect;
      Socket.prototype.connect = function(...args) {
        const values = Array.isArray(args[0]) ? args[0] : args;
        const first = values[0];
        const endpoint = first && typeof first === 'object' ? first
          : typeof first === 'number' || /^[0-9]+$/.test(String(first))
            ? { port: first, host: typeof values[1] === 'string' ? values[1] : 'localhost' }
            : { path: first };
        if (endpoint.path || !['127.0.0.1', '::1', 'localhost'].includes(endpoint.host ?? 'localhost')
          || !FIXTURE_PEERS.includes(Number(endpoint.port))) return deny();
        return connect.apply(this, args);
      };
    `;
    const apiBoot = `const FIXTURE_PORT = 8790, FIXTURE_PEERS = [3307, 8790];
      ${guard}
      await import('./src/index.ts');`;
    const frontendBoot = `const FIXTURE_PORT = 5190, FIXTURE_PEERS = [5190, 8790];
      ${guard}
      const { createServer } = await import('vite');
      const server = await createServer({ envDir: false, cacheDir: process.env.E2E_REPLACEMENT_VITE_CACHE,
        server: { host: '127.0.0.1', port: 5190, strictPort: true, open: false } });
      await server.listen();`;
    launch(['--import', 'tsx', '--input-type=module', '-e', apiBoot], 'backend', 'apiExternalRequests');
    launch(['--input-type=module', '-e', frontendBoot], 'frontend', 'frontendExternalRequests');
    for (const url of ['http://127.0.0.1:8790/health', 'http://127.0.0.1:8790/health/database', 'http://127.0.0.1:5190']) {
      const deadline = Date.now() + 60_000;
      while (true) {
        signal.throwIfAborted();
        if (children.some(entry => entry.exited) || Date.now() > deadline) throw Error();
        try {
          const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
          await response.body?.cancel(); if (response.ok) break;
        } catch { /* Only readiness booleans are retained. */ }
        await delay(250, undefined, { signal });
      }
    }
    summary.servicesReady = true;
    const test = launch([join(root, 'node_modules/@playwright/test/cli.js'), 'test', 'research-global-replacement-real.spec.ts',
      '--workers=1', '--retries=0', '--global-timeout=480000', '--reporter', fileURLToPath(import.meta.url),
      '--output', testOutput], 'frontend', null, true);
    const deadline = Date.now() + 510_000;
    while (!test.exited) {
      if (children.slice(0, 2).some(entry => entry.exited) || Date.now() > deadline) throw Error();
      await delay(250, undefined, { signal });
    }
    const exitCode = await test.done;
    if (test.overflow) throw Error();
    report = safeReport(JSON.parse(test.output));
    summary.testsFinished = true;
    summary.passed = exitCode === 0 && report.passed && report.errorCount === 0 && report.tests.length === 2
      && report.tests.every(item => item.passed && !item.skipped && !item.timedOut && item.errorCount === 0 && item.summaryPresent)
      && new Set(report.tests.map(item => item.replacement.width)).size === 2
      && report.tests.every(item => checks.every(key => item.replacement[key])
        && counters.every(key => item.replacement[key] === expectedCounts[key]));
  } catch { summary.passed = false; } finally {
    const hardStop = setTimeout(() => {
      for (const entry of children) groupSignal(entry, 'SIGKILL');
      summary.passed = false; summary.exitCode = 1; summary.interrupted = signal.aborted;
      try { rmSync(scratch, { recursive: true, force: true }); summary.scratchCleaned = true; writeSummary(); }
      finally { process.exit(1); }
    }, 8000);
    try {
      for (const entry of children) groupSignal(entry, 'SIGTERM');
      const deadline = Date.now() + 5000;
      while (children.some(entry => groupSignal(entry, 0)) && Date.now() < deadline) await delay(100);
      for (const entry of children) groupSignal(entry, 'SIGKILL');
      await Promise.all(children.map(entry => entry.done));
      const reapDeadline = Date.now() + 1000;
      while (children.some(entry => groupSignal(entry, 0)) && Date.now() < reapDeadline) await delay(50);
      summary.servicesCleaned = children.every(entry => !groupSignal(entry, 0));
      const screenshotPattern = /^replacement-(review|preview|paused|completed)-(1280|390)\.png$/;
      for (const file of readdirSync(testOutput, { recursive: true })) {
        if (screenshotPattern.test(basename(file)) && lstatSync(join(testOutput, file)).isFile()) {
          copyFileSync(join(testOutput, file), join(evidence, basename(file)));
        }
      }
      summary.screenshotCount = readdirSync(evidence).filter(file => screenshotPattern.test(file)).length;
      summary.passed &&= summary.screenshotCount === 8 && summary.apiExternalRequests === 0
        && summary.frontendExternalRequests === 0 && summary.servicesCleaned && !signal.aborted;
    } catch { summary.passed = false; } finally {
      try { rmSync(scratch, { recursive: true, force: true }); summary.scratchCleaned = true; }
      catch { summary.passed = false; }
      summary.interrupted = signal.aborted;
      summary.exitCode = summary.passed ? 0 : 1;
      try { writeSummary(); } finally {
        clearTimeout(hardStop);
        process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
      }
    }
  }
  process.exitCode = summary.exitCode;
  process.stdout.write(JSON.stringify(summary));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => {
    process.stdout.write(JSON.stringify({ passed: false, exitCode: 1,
      handoverAcknowledged: process.argv[2] === '--mysql-3307-handed-over',
      dedicatedDatabaseProvided: dedicatedDatabase(process.env.DATABASE_URL) }));
    process.exitCode = 1;
  });
}
