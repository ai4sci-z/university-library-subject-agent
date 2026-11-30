import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

// Run ONLY after the coordinator explicitly hands back the migrated 3307 fixture:
// node scripts/run-research-global-replan-browser.mjs --mysql-3307-handed-over [qa/evidence/custom-directory]
// This acknowledgement is not a lock or permission to preempt another thread.
// No migrations, containers, raw errors, authenticated traffic or server logs are retained.
const counters = ['completedRuns', 'globalPreviews', 'rejectedCandidates', 'approvedCandidates', 'rerunNodes',
  'reviewApprovals', 'pauseCommands', 'resumeCommands', 'modelCalls', 'inputTokens', 'outputTokens', 'costMicros',
  'externalRequests', 'pageErrors'];
const checks = ['fixtureCleaned', 'previewPersisted', 'rejectionPreservedBinding', 'oldOutputsPreserved',
  'oldPlanPreserved', 'attemptsInherited', 'budgetPreserved', 'manuscriptUnchanged', 'explicitResume'];

export default class SafeReporter {
  tests = [];
  printsToStdio() { return true; }
  onTestEnd(test, result) {
    const entry = { line: test.location.line, status: result.status, durationMs: result.duration,
      failureLines: [...new Set(result.errors.flatMap(error =>
        [...(error.stack ?? '').matchAll(/research-global-replan-real\.spec\.ts:(\d+):\d+/g)].map(match => Number(match[1]))))],
      failureKinds: [...new Set(result.errors.flatMap(error => {
        const message = error.message ?? '';
        return [
          [/selectOption/, 'select-option'], [/did not find some options/, 'option-missing'],
          [/element\(s\) not found/, 'locator-missing'], [/toBeChecked/, 'radio-not-checked'],
          [/Timeout|Timed out/, 'timeout'], [/toContainText/, 'text-mismatch']
        ].filter(([pattern]) => pattern.test(message)).map(([, kind]) => kind);
      }))] };
    const annotation = test.annotations.find(item => item.type === 'global-replan-summary');
    if (annotation) {
      try {
        const summary = JSON.parse(annotation.description);
        if ([1280, 390].includes(summary.width)
          && counters.every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0)
          && checks.every(key => typeof summary[key] === 'boolean')) {
          entry.globalReplan = Object.fromEntries(['width', ...counters, ...checks].map(key => [key, summary[key]]));
        }
      } catch { /* Only allowlisted aggregate counters and booleans reach evidence. */ }
    }
    this.tests.push(entry);
  }
  onEnd(result) { process.stdout.write(JSON.stringify({ status: result.status, tests: this.tests })); }
}

async function main() {
  // Gate before creating evidence, checking ports, connecting to MySQL or starting services.
  if (process.argv[2] !== '--mysql-3307-handed-over') {
    throw Error('Wait for the coordinator to explicitly hand over MySQL 3307.');
  }
  const root = resolve(import.meta.dirname, '..');
  const output = process.argv[3] ?? 'qa/evidence/research-global-replan-20260919/browser';
  if (process.argv.length > 4 || !/^qa\/evidence\/(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(output))
    throw Error('Use one relative output path below qa/evidence.');
  let evidence = root;
  for (const part of output.split('/')) {
    evidence = join(evidence, part);
    if (!existsSync(evidence)) mkdirSync(evidence);
    if (lstatSync(evidence).isSymbolicLink() || !lstatSync(evidence).isDirectory()) throw Error('Unsafe evidence directory.');
  }
  evidence = mkdtempSync(join(evidence, 'run-'));
  const scratch = mkdtempSync(join(tmpdir(), 'research-global-replan-browser-'));
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL'].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const children = [], controller = new AbortController();
  const signal = controller.signal;
  let phase = 'environment', report = null, code = 1;
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const listen = (server, port) => new Promise((ok, fail) => {
    server.once('error', fail); server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); ok(); });
  });
  const launch = (args, cwd, capture = false) => {
    signal.throwIfAborted();
    const child = spawn(process.execPath, args, { cwd: join(root, cwd), env, detached: true,
      stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
    const entry = { child, exited: false, output: '' }; children.push(entry);
    entry.done = new Promise(ok => {
      child.once('error', () => { entry.exited = true; ok(1); });
      child.once('close', value => { entry.exited = true; ok(value ?? 1); });
    });
    child.stdout?.on('data', data => { if (entry.output.length < 100_000) entry.output += data.toString(); });
    return entry;
  };
  const groupSignal = (entry, value) => {
    if (!entry.child.pid) return false;
    try { process.kill(-entry.child.pid, value); return true; } catch { return false; }
  };
  try {
    for (const dir of ['', 'backend', 'frontend']) for (const file of readdirSync(join(root, dir))) {
      if (/^\.env(?:\..+)?$/.test(file)) for (const key of Object.keys(parseEnv(readFileSync(join(root, dir, file), 'utf8')))) env[key] = '';
    }
    Object.assign(env, {
      NODE_ENV: 'test', PORT: '8790',
      CORS_ORIGIN: 'http://127.0.0.1:5190', FRONTEND_URL: 'http://127.0.0.1:5190',
      OAUTH_ENABLED: 'false', OAUTH_PROVIDER_NAME: 'Kimi', OAUTH_SCOPES: 'openid profile email', REDIS_URL: '',
      RESEARCH_PLANNER_MODE: 'deterministic', RESEARCH_EXECUTOR_MODE: 'deterministic', RESEARCH_EXECUTOR_MODEL_ID: '',
      RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: '4096', RESEARCH_EXECUTOR_TIMEOUT_MS: '2000',
      RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: '0', RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: '0',
      LLM_API_KEY: '', LLM_BASE_URL: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '',
      CUSTOM_LLM_API_KEY: '', CUSTOM_LLM_BASE_URL: '', CUSTOM_LLM_MODEL: '',
      VITE_API_URL: 'http://127.0.0.1:8790/trpc', VITE_BUILD_BASE: '/',
      E2E_BASE_URL: 'http://127.0.0.1:5190', E2E_API_ORIGIN: 'http://127.0.0.1:8790',
      E2E_RESEARCH_GLOBAL_REPLAN: '1', E2E_MYSQL_3307_HANDED_OVER: '1', PLAYWRIGHT_NO_COPY_PROMPT: '1'
    });
    env.DATABASE_URL = 'mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test';
    env.DEEPSEEK_USER_SCOPE_SECRET = 'fake-secret-research-global-replan-browser';
    env.JWT_SECRET = randomBytes(48).toString('hex');
    phase = 'port-preflight';
    for (const port of [8790, 5190]) {
      const probe = createServer(); await listen(probe, port);
      await new Promise(ok => probe.close(ok));
    }
    phase = 'existing-mysql-3307';
    await new Promise((ok, fail) => {
      const socket = connect({ host: '127.0.0.1', port: 3307, signal });
      socket.setTimeout(3000, () => socket.destroy(Error()));
      socket.once('connect', () => { socket.destroy(); ok(); }); socket.once('error', fail);
    });
    const apiBoot = `import { Server, Socket } from 'node:net';
      const listen = Server.prototype.listen;
      Server.prototype.listen = function(port, host, ...rest) { return listen.call(this, port, '127.0.0.1', ...rest); };
      const connect = Socket.prototype.connect;
      Socket.prototype.connect = function(...args) {
        const values = Array.isArray(args[0]) ? args[0] : args;
        const first = values[0];
        const endpoint = first && typeof first === 'object' ? first
          : typeof first === 'number' || /^[0-9]+$/.test(String(first))
            ? { port: first, host: typeof values[1] === 'string' ? values[1] : 'localhost' }
            : { path: first };
        if (endpoint.path || !['127.0.0.1', '::1', 'localhost'].includes(endpoint.host ?? 'localhost'))
          throw Error('Global replan fixture permits only loopback connections.');
        return connect.apply(this, args);
      };
      await import('./src/index.ts');`;
    launch(['--import', 'tsx', '--input-type=module', '-e', apiBoot], 'backend');
    launch([join(root, 'frontend/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5190', '--strictPort'], 'frontend');
    phase = 'readiness';
    for (const url of ['http://127.0.0.1:8790/health', 'http://127.0.0.1:8790/health/database', 'http://127.0.0.1:5190']) {
      const deadline = Date.now() + 60_000;
      while (true) {
        signal.throwIfAborted();
        if (children.some(entry => entry.exited) || Date.now() > deadline) throw Error();
        try {
          const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
          await response.body?.cancel(); if (response.ok) break;
        } catch { /* Only readiness status is retained. */ }
        await delay(250, undefined, { signal });
      }
    }
    phase = 'playwright';
    const test = launch([join(root, 'node_modules/@playwright/test/cli.js'), 'test', 'research-global-replan-real.spec.ts',
      '--workers=1', '--retries=0', '--global-timeout=420000', '--reporter', fileURLToPath(import.meta.url), '--output', scratch], 'frontend', true);
    const deadline = Date.now() + 450_000;
    while (!test.exited) {
      if (children.slice(0, 2).some(entry => entry.exited) || Date.now() > deadline) throw Error();
      await delay(250, undefined, { signal });
    }
    code = await test.done;
    report = JSON.parse(test.output);
    if (report.status !== 'passed' || report.tests.length !== 2
      || report.tests.some(test => test.status !== 'passed' || !test.globalReplan)) code = 1;
    if (code === 0 && (new Set(report.tests.map(test => test.globalReplan.width)).size !== 2
      || report.tests.some(({ globalReplan: value }) => checks.some(key => !value[key])
        || value.completedRuns !== 1 || value.globalPreviews !== 2 || value.rejectedCandidates !== 1
        || value.approvedCandidates !== 1 || value.rerunNodes !== 4 || value.reviewApprovals !== 1
        || value.pauseCommands !== 1 || value.resumeCommands !== 1
        || ['modelCalls', 'inputTokens', 'outputTokens', 'costMicros', 'externalRequests', 'pageErrors'].some(key => value[key] !== 0)))) code = 1;
    phase = 'complete';
  } catch { code = 1; } finally {
    const hardStop = setTimeout(() => {
      for (const entry of children) groupSignal(entry, 'SIGKILL');
      try {
        rmSync(scratch, { recursive: true, force: true });
        writeFileSync(join(evidence, 'summary.json'), JSON.stringify({ mode: 'deterministic', phase: 'shutdown-deadline', exitCode: 1 }));
      } finally { process.exit(1); }
    }, 8000);
    for (const entry of children) groupSignal(entry, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (children.some(entry => groupSignal(entry, 0)) && Date.now() < deadline) await delay(100);
    for (const entry of children) groupSignal(entry, 'SIGKILL');
    await Promise.all(children.map(entry => entry.done));
    try {
      const screenshotPattern = /^global-(review|preview|paused|completed)-(1280|390)\.png$/;
      for (const file of readdirSync(scratch, { recursive: true })) {
        if (screenshotPattern.test(basename(file)) && lstatSync(join(scratch, file)).isFile())
          copyFileSync(join(scratch, file), join(evidence, basename(file)));
      }
      if (code === 0 && readdirSync(evidence).filter(file => screenshotPattern.test(file)).length !== 8) code = 1;
      writeFileSync(join(evidence, 'summary.json'), JSON.stringify({ mode: 'deterministic', phase, exitCode: code,
        interrupted: signal.aborted, report }, null, 2));
    } finally { rmSync(scratch, { recursive: true, force: true }); clearTimeout(hardStop); }
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  }
  process.exitCode = code;
  console.log(`Research global replan browser ${code === 0 ? 'passed' : 'failed'} (${phase}); evidence: ${evidence}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => {
    console.error('Research global replan runner stopped. Explicit MySQL 3307 handover acknowledgement is required; no raw diagnostics retained.');
    process.exitCode = 1;
  });
}
