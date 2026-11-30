import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

// Usage: node scripts/run-research-model-browser.mjs [--reconciliation] [qa/evidence/custom-directory]
// Requires installed workspace/browser dependencies and the existing migrated MySQL fixture on 3307.
// Also serves as the reporter: never forward Playwright errors, stdout or stderr.
export default class SafeReporter {
  tests = [];
  printsToStdio() { return true; }
  onTestEnd(test, result) {
    const entry = { line: test.location.line, status: result.status, durationMs: result.duration };
    if (process.env.E2E_RESEARCH_MODEL_RECONCILIATION === '1') {
      entry.failureLines = [...new Set(result.errors.flatMap(error =>
        [...(error.stack ?? '').matchAll(/research-model-reconciliation-real\.spec\.ts:(\d+):\d+/g)].map(match => Number(match[1]))))];
      const annotation = test.annotations.find(item => item.type === 'reconciliation-summary');
      if (annotation) {
        try {
          const summary = JSON.parse(annotation.description);
          if (['receipt', 'reservation'].includes(summary.decision) && [1280, 390].includes(summary.width)
            && ['calls', 'inputTokens', 'outputTokens', 'costMicros', 'unknownCalls'].every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0)) {
            entry.reconciliation = Object.fromEntries(['decision', 'width', 'calls', 'inputTokens', 'outputTokens', 'costMicros', 'unknownCalls'].map(key => [key, summary[key]]));
          }
        } catch { /* Never retain raw test annotations or error output. */ }
      }
    }
    this.tests.push(entry);
  }
  onEnd(result) { process.stdout.write(JSON.stringify({ status: result.status, tests: this.tests })); }
}

async function main() {
  const root = resolve(import.meta.dirname, '..');
  const args = process.argv.slice(2);
  const reconciliation = args.includes('--reconciliation');
  const paths = args.filter(arg => arg !== '--reconciliation');
  const output = paths[0] ?? (reconciliation
    ? 'qa/evidence/research-model-reconciliation-20260919/browser'
    : 'qa/evidence/research-model-executor-20260919/browser');
  if (args.filter(arg => arg === '--reconciliation').length > 1 || paths.length > 1
    || !/^qa\/evidence\/(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(output))
    throw Error('Use optional --reconciliation and one relative output path below qa/evidence.');
  let evidence = root;
  for (const part of output.split('/')) {
    evidence = join(evidence, part);
    if (!existsSync(evidence)) mkdirSync(evidence);
    if (lstatSync(evidence).isSymbolicLink() || !lstatSync(evidence).isDirectory()) throw Error('Unsafe evidence directory.');
  }
  evidence = mkdtempSync(join(evidence, 'run-'));
  const scratch = mkdtempSync(join(tmpdir(), 'research-model-browser-'));
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL'].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const children = [], controller = new AbortController();
  const signal = controller.signal;
  let phase = 'environment', modelCalls = 0, report = null, code = 1;
  const scenarios = Object.fromEntries(['receipt', 'reservation'].map(name => [name, {
    calls: 0, failures: 0, successes: 0, analyze: 0, draft: 0, review: 0, outline: 0
  }]));
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const provider = createServer(async (req, res) => {
    if (reconciliation && req.method === 'GET' && /^\/__reconciliation\/(receipt|reservation)$/.test(req.url ?? '')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify(scenarios[req.url.split('/').at(-1)]));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    if (reconciliation) modelCalls += 1;
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 1_000_000) throw Error(); }
      const parsed = JSON.parse(body);
      const task = JSON.parse(parsed.messages[0].content.match(/<authoritative_task>([\s\S]*?)<\/authoritative_task>/)[1]);
      if (!['analyze', 'outline', 'draft', 'review'].includes(task.node.kind)) throw Error();
      let scenario;
      if (reconciliation) {
        const name = /^reconciliation-(receipt|reservation):/.exec(task.objective)?.[1];
        if (!name) throw Error();
        scenario = scenarios[name];
        scenario.calls += 1;
        scenario[task.node.kind] += 1;
        if (task.node.kind === 'analyze' && scenario.analyze === 1) {
          scenario.failures += 1;
          res.writeHead(name === 'receipt' ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(name === 'receipt'
            ? { error: { message: 'Local fixture unavailable', type: 'server_error' } }
            : { id: `fixture-${modelCalls}`, choices: [{ index: 0, message: { role: 'assistant', content: 'Invalid usage fixture.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: -1, completion_tokens: 7, total_tokens: 6 } }));
          return;
        }
        scenario.successes += 1;
      }
      const text = `Local model fixture ${task.node.kind}. Complete research text for browser acceptance. Evidence gaps are explicit; no external research was performed.`;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: `fixture-${reconciliation ? modelCalls : ++modelCalls}`, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 }
      }));
    } catch { if (!res.destroyed) res.writeHead(400).end(); }
  });
  const listen = (server, port) => new Promise((ok, fail) => {
    server.once('error', fail); server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); ok(); });
  });
  const launch = (args, cwd, capture = false) => {
    signal.throwIfAborted();
    const child = spawn(process.execPath, args, { cwd: join(root, cwd), env, detached: true, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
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
      RESEARCH_PLANNER_MODE: 'deterministic', RESEARCH_EXECUTOR_MODE: 'model', RESEARCH_EXECUTOR_MODEL_ID: 'customer-openai',
      RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: '4096', RESEARCH_EXECUTOR_TIMEOUT_MS: reconciliation ? '2000' : '45000',
      RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: '1000000', RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: '2000000',
      CUSTOM_LLM_BASE_URL: 'http://127.0.0.1:8791/v1', CUSTOM_LLM_MODEL: 'research-browser-fixture',
      CUSTOM_LLM_TRANSPORT: 'openai_chat_completions', CUSTOM_LLM_REASONING: 'false',
      LLM_API_KEY: '', LLM_BASE_URL: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '',
      VITE_API_URL: 'http://127.0.0.1:8790/trpc', VITE_BUILD_BASE: '/',
      E2E_BASE_URL: 'http://127.0.0.1:5190', E2E_API_ORIGIN: 'http://127.0.0.1:8790', PLAYWRIGHT_NO_COPY_PROMPT: '1'
    });
    if (reconciliation) env.E2E_RESEARCH_MODEL_RECONCILIATION = '1';
    env.DATABASE_URL = 'mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test';
    env.CUSTOM_LLM_API_KEY = 'fake-key-research-model-browser';
    env.DEEPSEEK_USER_SCOPE_SECRET = 'fake-secret-research-model-browser';
    env.JWT_SECRET = randomBytes(48).toString('hex');
    phase = 'port-preflight';
    for (const port of [8790, 5190, 8791]) {
      const probe = createTcpServer(); await listen(probe, port);
      await new Promise(ok => probe.close(ok));
    }
    phase = 'existing-mysql-3307';
    await new Promise((ok, fail) => {
      const socket = connect({ host: '127.0.0.1', port: 3307, signal });
      socket.setTimeout(3000, () => socket.destroy(Error()));
      socket.once('connect', () => { socket.destroy(); ok(); }); socket.once('error', fail);
    });
    await listen(provider, 8791);
    // Confine new-mode backend sockets as well as the spec's browser routing to loopback.
    const loopbackOnly = reconciliation ? `
      const { Socket } = await import('node:net');
      const connect = Socket.prototype.connect;
      Socket.prototype.connect = function(...args) {
        const values = Array.isArray(args[0]) ? args[0] : args;
        const first = values[0];
        const endpoint = first && typeof first === 'object' ? first
          : typeof first === 'number' || /^[0-9]+$/.test(String(first))
            ? { port: first, host: typeof values[1] === 'string' ? values[1] : 'localhost' }
            : { path: first };
        if (endpoint.path || !['127.0.0.1', '::1', 'localhost'].includes(endpoint.host ?? 'localhost'))
          throw Error('Reconciliation fixture permits only loopback connections.');
        return connect.apply(this, args);
      };` : '';
    // Restrict Hono's otherwise wildcard listener within this owned process only.
    const apiBoot = `import { Server } from 'node:net'; const listen = Server.prototype.listen;
      Server.prototype.listen = function(port, host, ...rest) { return listen.call(this, port, '127.0.0.1', ...rest); };
      ${loopbackOnly}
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
    const test = launch([join(root, 'node_modules/@playwright/test/cli.js'), 'test',
      reconciliation ? 'research-model-reconciliation-real.spec.ts' : 'research-agent-model.spec.ts',
      '--workers=1', '--retries=0', '--global-timeout=360000', '--reporter', fileURLToPath(import.meta.url), '--output', scratch], 'frontend', true);
    const deadline = Date.now() + 390_000;
    while (!test.exited) {
      if (children.slice(0, 2).some(entry => entry.exited) || Date.now() > deadline) throw Error();
      await delay(250, undefined, { signal });
    }
    code = await test.done;
    report = JSON.parse(test.output);
    if (report.status !== 'passed' || report.tests.length !== 2 || report.tests.some(test => test.status !== 'passed') || !modelCalls) code = 1;
    if (reconciliation && (modelCalls !== 8 || Object.values(scenarios).some(scenario =>
      scenario.calls !== 4 || scenario.failures !== 1 || scenario.successes !== 3
      || scenario.analyze !== 2 || scenario.draft !== 1 || scenario.review !== 1 || scenario.outline !== 0)
      || report.tests.some(test => !test.reconciliation))) code = 1;
    phase = 'complete';
  } catch { code = 1; } finally {
    const hardStop = setTimeout(() => {
      for (const entry of children) groupSignal(entry, 'SIGKILL'); provider.closeAllConnections();
      try {
        rmSync(scratch, { recursive: true, force: true });
        writeFileSync(join(evidence, 'summary.json'), JSON.stringify({ phase: 'shutdown-deadline', exitCode: 1, loopbackCalls: modelCalls,
          ...(reconciliation ? { mode: 'reconciliation', scenarios } : {}) }));
      } finally { process.exit(1); }
    }, 8000);
    for (const entry of children) groupSignal(entry, 'SIGTERM');
    const providerClosed = new Promise(ok => provider.close(ok)); provider.closeIdleConnections();
    const deadline = Date.now() + 5000;
    while (children.some(entry => groupSignal(entry, 0)) && Date.now() < deadline) await delay(100);
    for (const entry of children) groupSignal(entry, 'SIGKILL');
    provider.closeAllConnections();
    await Promise.all([...children.map(entry => entry.done), providerClosed]);
    try {
      const screenshotPattern = reconciliation ? /^reconciliation-(before|after)-(1280|390)\.png$/ : /^model-(waiting|completed)-(1280|390)\.png$/;
      for (const file of readdirSync(scratch, { recursive: true })) {
        if (screenshotPattern.test(basename(file)) && lstatSync(join(scratch, file)).isFile())
          copyFileSync(join(scratch, file), join(evidence, basename(file)));
      }
      if (reconciliation && code === 0 && readdirSync(evidence).filter(file => screenshotPattern.test(file)).length !== 4) code = 1;
      writeFileSync(join(evidence, 'summary.json'), JSON.stringify({ phase, exitCode: code, interrupted: signal.aborted, loopbackCalls: modelCalls,
        ...(reconciliation ? { mode: 'reconciliation', scenarios } : {}), report }, null, 2));
    } finally { rmSync(scratch, { recursive: true, force: true }); clearTimeout(hardStop); }
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  }
  process.exitCode = code;
  console.log(`Research model browser ${code === 0 ? 'passed' : 'failed'} (${phase}); evidence: ${evidence}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => { console.error('Research model browser runner failed; no raw diagnostic output retained.'); process.exitCode = 1; });
}
