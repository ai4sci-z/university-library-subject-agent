import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// Wait for the coordinator's explicit, quiescent MySQL 3307 handover before execution.
// This runner never starts/migrates/resets MySQL, uses daily3306, or reads project .env files.
// DATABASE_URL is supplied in the environment, never on the command line.
// node scripts/run-research-replan-generation-browser.mjs --dry-run
// node scripts/run-research-replan-generation-browser.mjs --mysql-3307-handed-over
const COUNTERS = ['completedSteps', 'refreshes', 'completedRuns', 'generationRequests', 'replanDecisions',
  'rejectedCandidates', 'approvedCandidates', 'pauseCommands', 'resumeCommands', 'reviewApprovals',
  'proposalCreations', 'proposalAcceptances', 'modelCalls', 'generationCalls', 'nodeCalls',
  'inputTokens', 'outputTokens', 'costMicros', 'externalRequests', 'pageErrors', 'screenshots'];
const CHECKS = ['fixtureCleaned', 'connectionsClosed', 'metricsCaptured', 'stylePipelineVerified', 'previewPersisted', 'rejectionPreservedBinding',
  'approvalStayedPaused', 'explicitResume', 'upstreamReused', 'oldOutputsPreserved', 'oldPlanPreserved',
  'generationChargedToRun', 'draftBucketUnaffected', 'historyVerified', 'manuscriptUnchangedUntilAcceptance',
  'acceptedRevisionPersisted', 'noOverflow'];
const EXPECTED = { completedSteps: 15, refreshes: 4, completedRuns: 1, generationRequests: 2,
  replanDecisions: 2, rejectedCandidates: 1, approvedCandidates: 1, pauseCommands: 1, resumeCommands: 1,
  reviewApprovals: 1, proposalCreations: 1, proposalAcceptances: 1, modelCalls: 6, generationCalls: 2,
  nodeCalls: 4, inputTokens: 210, outputTokens: 74, costMicros: 358, externalRequests: 0, pageErrors: 0,
  screenshots: 5 };
const integer = value => Number.isSafeInteger(value) && value >= 0;
function safeScenario(value) {
  if (!value || ![1280, 390].includes(value.width) || !COUNTERS.every(key => integer(value[key]))
    || !CHECKS.every(key => typeof value[key] === 'boolean')) return null;
  return Object.fromEntries(['width', ...COUNTERS, ...CHECKS].map(key => [key, value[key]]));
}

export default class SafeReporter {
  tests = [];
  errorCount = 0;
  printsToStdio() { return true; }
  onStdOut() {}
  onStdErr() {}
  onError() { this.errorCount += 1; }
  onTestEnd(test, result) {
    const phase = Number(test.annotations.filter(item => item.type === 'generation-phase').at(-1)?.description ?? 0);
    const lines = [...new Set(result.errors.flatMap(error => [...(error.stack ?? '')
      .matchAll(/research-replan-generation-real\.spec\.ts:(\d+):\d+/g)].map(match => Number(match[1]))))];
    const entry = { passed: result.status === 'passed', skipped: result.status === 'skipped',
      timedOut: result.status === 'timedOut', retry: result.retry, errorCount: result.errors.length,
      durationMs: Math.round(result.duration), phase: integer(phase) && phase <= 15 ? phase : 0,
      failureLines: lines, scenario: null };
    try {
      const annotation = test.annotations.find(item => item.type === 'replan-generation-summary');
      if (annotation) entry.scenario = safeScenario(JSON.parse(annotation.description));
    } catch { /* Never retain errors, request bodies, raw text or unknown annotation fields. */ }
    this.tests.push(entry);
  }
  onEnd(result) {
    process.stdout.write(JSON.stringify({ passed: result.status === 'passed', errorCount: this.errorCount, tests: this.tests }));
  }
}

function safeReport(value) {
  if (!value || typeof value.passed !== 'boolean' || !integer(value.errorCount)
    || !Array.isArray(value.tests) || value.tests.length > 2) throw Error();
  return { passed: value.passed, errorCount: value.errorCount, tests: value.tests.map(item => {
    if (!item || !['passed', 'skipped', 'timedOut'].every(key => typeof item[key] === 'boolean')
      || !['retry', 'errorCount', 'durationMs', 'phase'].every(key => integer(item[key])) || item.phase > 15
      || !Array.isArray(item.failureLines) || !item.failureLines.every(integer)) throw Error();
    return { ...Object.fromEntries(['passed', 'skipped', 'timedOut', 'retry', 'errorCount', 'durationMs', 'phase']
      .map(key => [key, item[key]])), failureLines: item.failureLines.slice(0, 20), scenario: safeScenario(item.scenario) };
  }) };
}

function dedicatedDatabase(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'mysql:' && url.hostname === '127.0.0.1' && url.port === '3307'
      && url.pathname === '/subject_agent_test' && url.username === 'subject_agent' && !url.search && !url.hash;
  } catch { return false; }
}
const fixtureText = (kind, occurrence) => `Local rework fixture ${kind} ${occurrence}. Complete synthetic draft. Evidence gaps remain explicit; no external research was performed.`;
const proposal = { schemaVersion: 1, actions: ['Separate evidence from uncertainty.'],
  checkpoints: ['State evidence gaps explicitly.'], evidenceKeys: [] };
const newModelCounts = () => ({ calls: 0, generation: 0, analyze: 0, draft: 0, review: 0, outline: 0, invalid: 0,
  fullDraftInputs: 0, feedbackInputs: 0, upstreamInputs: 0, revisedDraftInputs: 0 });

async function main() {
  const root = resolve(import.meta.dirname, '..');
  if (process.argv.length === 3 && process.argv[2] === '--dry-run') {
    const filesPresent = ['node_modules/@playwright/test/cli.js', 'frontend/e2e/research-replan-generation-real.spec.ts',
      'backend/src/lib/research-replan-generation-store.ts', 'backend/src/lib/research-replan-generation-model.ts']
      .every(file => existsSync(join(root, file)));
    process.stdout.write(JSON.stringify({ dryRun: true, filesPresent, servicesStarted: false, databaseOpened: false,
      projectEnvRead: false, requiresExplicitHandover: true, expectedViewports: [1280, 390], expectedMigrations: 60 }));
    process.exitCode = filesPresent ? 0 : 1;
    return;
  }
  // Gate before any port probe, DB connection, directory creation or child process.
  if (process.argv.length !== 3 || process.argv[2] !== '--mysql-3307-handed-over'
    || !dedicatedDatabase(process.env.DATABASE_URL)) throw Error();
  let evidence = root;
  for (const part of 'qa/evidence/research-replan-generation-20260919/browser'.split('/')) {
    evidence = join(evidence, part);
    if (!existsSync(evidence)) mkdirSync(evidence, { mode: 0o700 });
    if (lstatSync(evidence).isSymbolicLink() || !lstatSync(evidence).isDirectory()) throw Error();
  }
  evidence = mkdtempSync(join(evidence, 'run-'));
  const scratch = mkdtempSync(join(tmpdir(), 'research-replan-generation-browser-'));
  const snapshotRoot = join(scratch, 'source');
  const sourceHashes = [];
  const testOutput = join(scratch, 'playwright');
  mkdirSync(testOutput, { mode: 0o700 });
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL'].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  Object.assign(env, {
    NODE_ENV: 'test', NODE_OPTIONS: '', PORT: '8790', DATABASE_URL: process.env.DATABASE_URL,
    CORS_ORIGIN: 'http://127.0.0.1:5190', FRONTEND_URL: 'http://127.0.0.1:5190',
    OAUTH_ENABLED: 'false', OAUTH_PROVIDER_NAME: 'Kimi', OAUTH_SCOPES: 'openid profile email', REDIS_URL: '',
    RESEARCH_PLANNER_MODE: 'deterministic', RESEARCH_EXECUTOR_MODE: 'model', RESEARCH_EXECUTOR_MODEL_ID: 'customer-openai',
    RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: '4096', RESEARCH_EXECUTOR_TIMEOUT_MS: '3000',
    RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: '1000000', RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: '2000000',
    CUSTOM_LLM_BASE_URL: 'http://127.0.0.1:8791/v1', CUSTOM_LLM_MODEL: 'research-rework-browser-fixture',
    CUSTOM_LLM_TRANSPORT: 'openai_chat_completions', CUSTOM_LLM_REASONING: 'false',
    LLM_API_KEY: '', LLM_BASE_URL: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '',
    VITE_API_URL: 'http://127.0.0.1:8790/trpc', VITE_BUILD_BASE: '/',
    E2E_BASE_URL: 'http://127.0.0.1:5190', E2E_API_ORIGIN: 'http://127.0.0.1:8790',
    E2E_RESEARCH_REPLAN_GENERATION: '1', E2E_MYSQL_3307_HANDED_OVER: '1', PLAYWRIGHT_NO_COPY_PROMPT: '1',
    E2E_GENERATION_VITE_CACHE: join(scratch, 'vite-cache')
  });
  env.JWT_SECRET = randomBytes(48).toString('hex');
  env.DEEPSEEK_USER_SCOPE_SECRET = randomBytes(48).toString('hex');
  env.CUSTOM_LLM_API_KEY = randomBytes(24).toString('hex');
  const summary = { passed: false, phase: 'environment', handoverAcknowledged: true, projectEnvRead: false,
    portsAvailable: false, databaseReady: false, sourceSnapshotReady: false, sourceDriftCount: 0, servicesReady: false, testsFinished: false,
    servicesCleaned: false, providerClosed: false, scratchCleaned: false, databaseReturned: false,
    apiExternalRequests: 0, frontendExternalRequests: 0, fixtureRequests: 0, invalidFixtureRequests: 0,
    screenshotCount: 0, interrupted: false, errorCode: null, exitCode: 1 };
  const scenarios = { 1280: newModelCounts(), 390: newModelCounts() };
  const children = [], controller = new AbortController(), signal = controller.signal;
  let report = null, beforeDatabase = null, afterDatabase = null;
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const provider = createServer(async (req, res) => {
    if (req.method === 'GET' && /^\/__generation\/(1280|390)$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify(scenarios[req.url.split('/').at(-1)])); return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      summary.invalidFixtureRequests += 1; res.writeHead(404).end(); return;
    }
    summary.fixtureRequests += 1;
    let scenario;
    try {
      if (req.headers.authorization !== `Bearer ${env.CUSTOM_LLM_API_KEY}`) throw Error();
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 1_000_000) throw Error(); }
      const parsed = JSON.parse(body);
      if (parsed.model !== env.CUSTOM_LLM_MODEL || parsed.stream === true || !Array.isArray(parsed.messages)) throw Error();
      const rework = parsed.messages.find(message => message.role === 'user')?.content
        ?.match(/^<untrusted_rework_data>([\s\S]*)<\/untrusted_rework_data>$/);
      const task = JSON.parse(rework ? rework[1]
        : parsed.messages[0].content.match(/<authoritative_task>([\s\S]*?)<\/authoritative_task>/)[1]);
      const width = /^rework-(1280|390):/.exec(task.objective)?.[1];
      if (!width) throw Error();
      scenario = scenarios[width]; scenario.calls += 1;
      let content, usage;
      if (rework) {
        scenario.generation += 1;
        if (task.draft !== fixtureText('draft', 1) || !task.feedback?.normalized
          || !Array.isArray(task.dependencyOutputs) || !task.dependencyOutputs.length
          || !task.dependencyOutputs.every(value => typeof value.outputContent === 'string' && value.outputContent.length > 0)
          || !Array.isArray(task.sections) || !task.sections.length || !Array.isArray(task.contextEvidence)
          || parsed.response_format?.type !== 'json_object') throw Error();
        scenario.fullDraftInputs += 1; scenario.feedbackInputs += 1; scenario.upstreamInputs += 1;
        content = JSON.stringify(proposal);
        usage = { prompt_tokens: 43, completion_tokens: 23, total_tokens: 66 };
      } else {
        const kind = task.node?.kind;
        if (!['analyze', 'draft', 'review', 'outline'].includes(kind)) throw Error();
        scenario[kind] += 1;
        if (kind === 'draft' && scenario.draft === 2) {
          if (!task.node.instructions?.includes(proposal.actions[0]) || !task.node.instructions?.includes('rework feedback 2')) throw Error();
          scenario.revisedDraftInputs += 1;
        }
        content = fixtureText(kind, scenario[kind]);
        usage = { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 };
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: `fixture-${summary.fixtureRequests}`,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
    } catch {
      summary.invalidFixtureRequests += 1;
      if (scenario) scenario.invalid += 1;
      if (!res.destroyed) res.writeHead(400).end();
    }
  });
  const listen = (server, port) => new Promise((ok, fail) => {
    server.once('error', fail); server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); ok(); });
  });
  const groupSignal = (entry, value) => {
    if (!entry.child.pid) return false;
    try { process.kill(-entry.child.pid, value); return true; } catch { return false; }
  };
  const launch = (args, cwd, counter, capture = false) => {
    signal.throwIfAborted();
    const child = spawn(process.execPath, args, { cwd: join(snapshotRoot, cwd), env, detached: true,
      stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore', 'ipc'] });
    const entry = { child, exited: false, output: '', overflow: false }; children.push(entry);
    entry.done = new Promise(ok => {
      child.once('error', () => { entry.exited = true; ok(1); });
      child.once('close', value => { entry.exited = true; ok(value ?? 1); });
    });
    child.on('message', message => { if (counter && message?.blockedConnection === true) summary[counter] += 1; });
    child.stdout?.on('data', data => {
      if (entry.output.length + data.length > 100_000) entry.overflow = true;
      else entry.output += data.toString();
    });
    return entry;
  };
  const databaseSnapshot = async () => {
    const mysql = createRequire(join(root, 'backend/package.json'))('mysql2/promise');
    const connection = await mysql.createConnection({ uri: env.DATABASE_URL, connectTimeout: 3000 });
    try {
      const [tables] = await connection.query({ sql: "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME", timeout: 5000 });
      let businessRows = 0, migrations = 0;
      for (const table of tables) {
        if (!/^[a-z_0-9]+$/.test(table.name)) throw Error();
        const [rows] = await connection.query({ sql: `SELECT COUNT(*) AS count FROM \`${table.name}\``, timeout: 5000 });
        if (table.name === '__drizzle_migrations') migrations = Number(rows[0].count);
        else businessRows += Number(rows[0].count);
      }
      await connection.query({ sql: 'SELECT dispatch_state, lease_epoch, compiled_result_hash, output_replan_id FROM research_replan_generation_jobs LIMIT 0', timeout: 5000 });
      return { tables: tables.length, migrations, businessRows, connectionClosed: true };
    } finally { await connection.end(); }
  };
  const writeSummary = () => writeFileSync(join(evidence, 'summary.json'), JSON.stringify({ ...summary, scenarios,
    ...(report ? { report } : {}) }, null, 2), { mode: 0o600 });
  try {
    summary.phase = 'source-snapshot';
    const copySource = relative => {
      if (/^\.env(?:\..+)?$/.test(basename(relative))) throw Error();
      const from = join(root, relative), to = join(snapshotRoot, relative), stat = lstatSync(from);
      if (stat.isSymbolicLink()) throw Error();
      if (stat.isDirectory()) {
        mkdirSync(to, { recursive: true, mode: 0o700 });
        for (const name of readdirSync(from).sort()) copySource(join(relative, name));
      } else if (stat.isFile()) {
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        const bytes = readFileSync(from);
        writeFileSync(to, bytes, { mode: 0o600 });
        sourceHashes.push({ path: relative, sha256: createHash('sha256').update(bytes).digest('hex') });
      } else throw Error();
    };
    for (const relative of ['package.json', 'backend/package.json', 'backend/tsconfig.json', 'backend/src',
      'frontend/package.json', 'frontend/tsconfig.json', 'frontend/vite.config.ts', 'frontend/postcss.config.js',
      'frontend/tailwind.config.ts', 'frontend/index.html',
      'frontend/playwright.config.ts', 'frontend/src', 'frontend/public', 'frontend/e2e/helpers/export-loop.ts',
      'frontend/e2e/research-replan-generation-real.spec.ts', 'scripts/run-research-replan-generation-browser.mjs']) copySource(relative);
    for (const relative of ['node_modules', 'backend/node_modules', 'frontend/node_modules']) {
      if (existsSync(join(root, relative))) symlinkSync(join(root, relative), join(snapshotRoot, relative), 'dir');
    }
    if (sourceHashes.some(file => createHash('sha256').update(readFileSync(join(root, file.path))).digest('hex') !== file.sha256)) throw Error();
    writeFileSync(join(evidence, 'source-sha256.json'), JSON.stringify({ isolatedServices: true, files: sourceHashes }, null, 2), { mode: 0o600 });
    summary.sourceSnapshotReady = true;
    summary.phase = 'port-preflight';
    for (const port of [8790, 5190, 8791]) {
      signal.throwIfAborted();
      const probe = createTcpServer(); await listen(probe, port); await new Promise(ok => probe.close(ok));
    }
    summary.portsAvailable = true; summary.phase = 'database-preflight';
    beforeDatabase = await databaseSnapshot();
    if (beforeDatabase.tables !== 107 || beforeDatabase.migrations !== 62 || beforeDatabase.businessRows !== 0) throw Error();
    summary.databaseReady = true;
    await listen(provider, 8791);
    // No .env parsing: suppress file discovery before importing the application. The
    // guard affects only these owned test processes and preserves ordinary source reads.
    const guard = `
      import fs from 'node:fs';
      import { basename } from 'node:path';
      import { fileURLToPath } from 'node:url';
      import { syncBuiltinESMExports } from 'node:module';
      import { Server, Socket } from 'node:net';
      const isEnv = value => /^\\.env(?:\\..+)?$/.test(basename(value instanceof URL ? fileURLToPath(value) : String(value)));
      const exists = fs.existsSync, read = fs.readFileSync, readAsync = fs.promises.readFile;
      fs.existsSync = path => isEnv(path) ? false : exists(path);
      fs.readFileSync = function(path, ...args) { if (isEnv(path)) throw Error('Project environment read blocked.'); return read.call(this, path, ...args); };
      fs.promises.readFile = async function(path, ...args) { if (isEnv(path)) throw Error('Project environment read blocked.'); return readAsync.call(this, path, ...args); };
      syncBuiltinESMExports();
      const deny = () => { process.send?.({ blockedConnection: true }); throw Error('Fixture connection blocked.'); };
      const listen = Server.prototype.listen;
      Server.prototype.listen = function(...args) {
        const first = args[0], port = typeof first === 'object' ? first?.port : first;
        if (Number(port) !== FIXTURE_PORT) return deny();
        const callback = typeof args.at(-1) === 'function' ? args.at(-1) : undefined;
        return listen.call(this, { ...(typeof first === 'object' ? first : {}), port: FIXTURE_PORT, host: '127.0.0.1' }, callback);
      };
      const connect = Socket.prototype.connect;
      Socket.prototype.connect = function(...args) {
        const values = Array.isArray(args[0]) ? args[0] : args, first = values[0];
        const endpoint = first && typeof first === 'object' ? first
          : typeof first === 'number' || /^[0-9]+$/.test(String(first))
            ? { port: first, host: typeof values[1] === 'string' ? values[1] : 'localhost' } : { path: first };
        if (endpoint.path || !['127.0.0.1', '::1', 'localhost'].includes(endpoint.host ?? 'localhost')
          || !FIXTURE_PEERS.includes(Number(endpoint.port))) return deny();
        return connect.apply(this, args);
      };`;
    summary.phase = 'services';
    launch(['--import', 'tsx', '--input-type=module', '-e', `const FIXTURE_PORT=8790, FIXTURE_PEERS=[3307,8790,8791]; ${guard}
      await import('./src/index.ts');`], 'backend', 'apiExternalRequests');
    launch(['--input-type=module', '-e', `const FIXTURE_PORT=5190, FIXTURE_PEERS=[5190,8790]; ${guard}
      const { createServer } = await import('vite');
      const server = await createServer({ envDir: false, cacheDir: process.env.E2E_GENERATION_VITE_CACHE,
        server: { host:'127.0.0.1', port:5190, strictPort:true, open:false } }); await server.listen();`],
    'frontend', 'frontendExternalRequests');
    for (const url of ['http://127.0.0.1:8790/health', 'http://127.0.0.1:8790/health/database', 'http://127.0.0.1:5190']) {
      const deadline = Date.now() + 60_000;
      while (true) {
        signal.throwIfAborted();
        if (children.some(entry => entry.exited) || Date.now() > deadline) throw Error();
        try {
          const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
          await response.body?.cancel(); if (response.ok) break;
        } catch { /* Only safe readiness state is retained. */ }
        await delay(250, undefined, { signal });
      }
    }
    summary.servicesReady = true; summary.phase = 'playwright';
    const test = launch([join(root, 'node_modules/@playwright/test/cli.js'), 'test', 'research-replan-generation-real.spec.ts',
      '--workers=1', '--retries=0', '--global-timeout=480000', '--reporter', join(snapshotRoot, 'scripts/run-research-replan-generation-browser.mjs'), '--output', testOutput],
    'frontend', null, true);
    const deadline = Date.now() + 510_000;
    while (!test.exited) {
      signal.throwIfAborted();
      if (children.slice(0, 2).some(entry => entry.exited) || Date.now() > deadline) throw Error();
      await delay(250, undefined, { signal });
    }
    const exitCode = await test.done;
    if (test.overflow) throw Error();
    report = safeReport(JSON.parse(test.output)); summary.testsFinished = true;
    summary.passed = exitCode === 0 && report.passed && report.errorCount === 0 && report.tests.length === 2
      && report.tests.every(item => item.passed && !item.skipped && !item.timedOut && item.errorCount === 0 && item.retry === 0 && item.scenario)
      && new Set(report.tests.map(item => item.scenario.width)).size === 2
      && report.tests.every(item => COUNTERS.every(key => item.scenario[key] === EXPECTED[key]) && CHECKS.every(key => item.scenario[key]));
    summary.phase = 'complete';
  } catch (error) {
    summary.passed = false;
    if (['EACCES', 'EPERM', 'EADDRINUSE', 'ECONNREFUSED', 'ETIMEDOUT', 'ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error?.code)) summary.errorCode = error.code;
  } finally {
    const hardStop = setTimeout(() => {
      children.forEach(entry => groupSignal(entry, 'SIGKILL')); provider.closeAllConnections();
      summary.passed = false; summary.exitCode = 1;
      try { rmSync(scratch, { recursive: true, force: true }); summary.scratchCleaned = true; writeSummary(); }
      finally { process.exit(1); }
    }, 20_000);
    try {
      children.forEach(entry => groupSignal(entry, 'SIGTERM'));
      const closed = new Promise(ok => provider.close(ok)); provider.closeIdleConnections();
      const deadline = Date.now() + 5000;
      while (children.some(entry => groupSignal(entry, 0)) && Date.now() < deadline) await delay(100);
      children.forEach(entry => groupSignal(entry, 'SIGKILL')); provider.closeAllConnections();
      await Promise.all([...children.map(entry => entry.done), closed]);
      const reapDeadline = Date.now() + 1000;
      while (children.some(entry => groupSignal(entry, 0)) && Date.now() < reapDeadline) await delay(50);
      summary.servicesCleaned = children.every(entry => !groupSignal(entry, 0)); summary.providerClosed = !provider.listening;
      const pattern = /^generation-(preview|paused|review|completed|proposal)-(1280|390)\.png$/;
      for (const file of readdirSync(testOutput, { recursive: true })) {
        if (pattern.test(basename(file)) && lstatSync(join(testOutput, file)).isFile()) copyFileSync(join(testOutput, file), join(evidence, basename(file)));
      }
      summary.screenshotCount = readdirSync(evidence).filter(file => pattern.test(file)).length;
      const changed = sourceHashes.filter(file => !existsSync(join(root, file.path))
        || createHash('sha256').update(readFileSync(join(root, file.path))).digest('hex') !== file.sha256).map(file => file.path);
      summary.sourceDriftCount = changed.length;
      writeFileSync(join(evidence, 'source-drift.json'), JSON.stringify({ isolatedServices: true, changed }, null, 2), { mode: 0o600 });
      if (summary.databaseReady) {
        afterDatabase = await databaseSnapshot();
        summary.databaseReturned = JSON.stringify(afterDatabase) === JSON.stringify(beforeDatabase);
        writeFileSync(join(evidence, 'handoff.json'), JSON.stringify({ before: beforeDatabase, after: afterDatabase,
          returned: summary.databaseReturned, servicesStopped: summary.servicesCleaned && summary.providerClosed }, null, 2), { mode: 0o600 });
      }
      summary.passed &&= summary.screenshotCount === 10 && summary.apiExternalRequests === 0 && summary.frontendExternalRequests === 0
        && summary.fixtureRequests === 12 && summary.invalidFixtureRequests === 0 && summary.databaseReturned
        && summary.servicesCleaned && summary.providerClosed && !signal.aborted
        && Object.values(scenarios).every(value => value.calls === 6 && value.generation === 2 && value.analyze === 1
          && value.draft === 2 && value.review === 1 && value.outline === 0 && value.invalid === 0
          && value.fullDraftInputs === 2 && value.feedbackInputs === 2 && value.upstreamInputs === 2 && value.revisedDraftInputs === 1);
    } catch { summary.passed = false; } finally {
      try { rmSync(scratch, { recursive: true, force: true }); summary.scratchCleaned = true; }
      catch { summary.passed = false; }
      summary.interrupted = signal.aborted; summary.exitCode = summary.passed ? 0 : 1;
      try { writeSummary(); } finally { clearTimeout(hardStop); process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); }
    }
  }
  process.stdout.write(JSON.stringify(summary)); process.exitCode = summary.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => {
    process.stdout.write(JSON.stringify({ passed: false, exitCode: 1,
      handoverAcknowledged: process.argv[2] === '--mysql-3307-handed-over',
      dedicatedDatabaseProvided: dedicatedDatabase(process.env.DATABASE_URL) }));
    process.exitCode = 1;
  });
}
