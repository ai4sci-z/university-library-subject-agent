import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { arch, platform, release } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const runtime = join(root, '.runtime/browser-compatibility');
const browsersPath = join(runtime, 'browsers');
// 0060/0061 add moderation result fields without adding tables. Keep the
// browser runner aligned with the release candidate's migration head.
const EXPECTED_MIGRATIONS = 62;
const require = createRequire(join(root, 'package.json'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const ids = ['chromium', 'firefox', 'webkit', 'chrome', 'msedge'];
const cleanError = value => String(value ?? '').replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
  .replace(/mysql:\/\/\S+/g, '[DATABASE_URL]').replace(/eyJ[A-Za-z0-9_.-]+/g, '[TOKEN]').slice(0, 1500);

export function readWorkingTreeStatus(repositoryRoot = root) {
  const result = spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: repositoryRoot, encoding: 'utf8'
  });
  if (result.status !== 0) throw Error(`Unable to inspect git worktree: ${cleanError(result.stderr)}`);
  const entries = result.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
  return { clean: entries.length === 0, entries };
}

export default class CompatibilityReporter {
  tests = [];
  errors = [];
  onStdOut() {}
  onStdErr() {}
  printsToStdio() { return true; }
  onError(error) { this.errors.push(cleanError(error.message)); }
  onTestEnd(test, result) {
    const summary = test.annotations.find(value => value.type === 'compatibility-summary');
    this.tests.push({ project: test.parent.project().name, title: test.title, status: result.status,
      retry: result.retry, durationMs: Math.round(result.duration),
      phase: test.annotations.filter(value => value.type === 'compatibility-phase').at(-1)?.description ?? 'setup',
      errors: result.errors.map(error => cleanError(error.message)),
      scenario: summary ? JSON.parse(summary.description) : null });
    if (process.env.COMPATIBILITY_PROGRESS_PATH) writeJson(process.env.COMPATIBILITY_PROGRESS_PATH,
      { updatedAt: new Date().toISOString(), tests: this.tests, errors: this.errors });
  }
  onEnd(result) { process.stdout.write(JSON.stringify({ status: result.status, tests: this.tests, errors: this.errors })); }
}

async function inventory() {
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
  const engines = require('@playwright/test');
  const rows = [];
  for (const id of ids) {
    const engine = ['chrome', 'msedge'].includes(id) ? 'chromium' : id;
    let browser;
    try {
      browser = await engines[engine].launch({ headless: true, timeout: 20_000,
        ...(['chrome', 'msedge'].includes(id) ? { channel: id } : {}) });
      rows.push({ id, engine, kind: ['chrome', 'msedge'].includes(id) ? 'branded-channel' : 'playwright-engine',
        status: 'available', version: browser.version(),
        executable: ['chrome', 'msedge'].includes(id) ? `Playwright channel ${id}` : engines[engine].executablePath() });
    } catch (error) {
      rows.push({ id, engine, kind: ['chrome', 'msedge'].includes(id) ? 'branded-channel' : 'playwright-engine',
        status: /doesn.t exist|not found|not installed/i.test(String(error)) ? 'missing' : 'launch-failed',
        version: null, reason: cleanError(String(error).split('\n').slice(0, 3).join('\n')) });
    } finally { await browser?.close(); }
  }
  return { capturedAt: new Date().toISOString(), platform: platform(), arch: arch(), osRelease: release(),
    node: process.version, playwright: require('@playwright/test/package.json').version, browsers: rows,
    limitations: ['WebKit is not branded Safari.', 'Viewports are not browser major versions.',
      'This matrix does not prove the latest two major releases of branded browsers.'] };
}

const listen = (server, port) => new Promise((ok, fail) => {
  server.once('error', fail); server.listen(port, '127.0.0.1', ok);
});
async function assertPortsFree() {
  for (const port of [3307, 5192, 8792]) {
    const probe = createServer();
    await listen(probe, port); await new Promise(ok => probe.close(ok));
  }
}

// Applied only in owned source-snapshot service processes. No project .env is copied.
const networkGuard = `
  import { Server, Socket } from 'node:net';
  const deny=()=>{process.send?.({blockedConnection:true});throw Error('Non-fixture connection blocked');};
  const listen=Server.prototype.listen;
  Server.prototype.listen=function(...args){
    const first=args[0],port=typeof first==='object'?first?.port:first;
    if(Number(port)!==FIXTURE_PORT)return deny();
    const callback=typeof args.at(-1)==='function'?args.at(-1):undefined;
    return listen.call(this,{...(typeof first==='object'?first:{}),port:FIXTURE_PORT,host:'127.0.0.1'},callback);
  };
  const connect=Socket.prototype.connect;
  Socket.prototype.connect=function(...args){
    const values=Array.isArray(args[0])?args[0]:args,first=values[0];
    const endpoint=first&&typeof first==='object'?first:{port:first,host:typeof values[1]==='string'?values[1]:'localhost'};
    if(endpoint.path||!['127.0.0.1','::1','localhost'].includes(endpoint.host??'localhost')
      ||!FIXTURE_PEERS.includes(Number(endpoint.port)))return deny();
    return connect.apply(this,args);
  };`;

async function main() {
  if (process.argv[2] === '--inventory' && process.argv.length === 3) {
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    const value = await inventory(); writeJson(join(runtime, 'inventory.json'), value);
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); return;
  }
  if (process.argv.length !== 3 || process.argv[2] !== '--mysql-3307-handed-over') {
    throw Error('Use --inventory or --mysql-3307-handed-over. The latter owns a NEW temporary 3307 container; all three ports must be free.');
  }
  await assertPortsFree();
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const evidence = mkdtempSync(join(runtime, 'run-'));
  const snapshot = join(evidence, 'source');
  const output = join(evidence, 'artifacts');
  const source = [];
  const children = [];
  const project = `subject-compat-${randomBytes(6).toString('hex')}`;
  const dockerArgs = ['compose', '--project-name', project, '--file', join(snapshot, 'backend/docker-compose.test.yml')];
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'DOCKER_HOST', 'DOCKER_CONTEXT']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  Object.assign(env, { NODE_ENV: 'test', NODE_OPTIONS: '', DATABASE_URL: 'mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test',
    MIGRATION_DATABASE_URL: 'mysql://root:test_root_password@127.0.0.1:3307/subject_agent_test',
    PORT: '8792', CORS_ORIGIN: 'http://127.0.0.1:5192', FRONTEND_URL: 'http://127.0.0.1:5192',
    VITE_API_URL: 'http://127.0.0.1:8792/trpc', E2E_BASE_URL: 'http://127.0.0.1:5192', VITE_BUILD_BASE: '/',
    OAUTH_ENABLED: 'false', REDIS_URL: '', BROWSER_COMPATIBILITY_SLOT: '1',
    RESEARCH_PLANNER_MODE: 'deterministic', RESEARCH_EXECUTOR_MODE: 'deterministic',
    PLAYWRIGHT_BROWSERS_PATH: browsersPath, PLAYWRIGHT_NO_COPY_PROMPT: '1' });
  env.JWT_SECRET = randomBytes(48).toString('hex');
  env.DEEPSEEK_USER_SCOPE_SECRET = randomBytes(48).toString('hex');
  const workingTree = readWorkingTreeStatus(root);
  const summary = { evidence, phase: 'snapshot', passedAvailable: false, completeRequestedMatrix: false,
    procurementTwoMajorVersionsVerified: false,
    projectEnvRead: false, productHttpMocks: 0, paidModelCalls: 0, blockedServiceConnections: 0,
    sourceDrift: [], worktreeClean: workingTree.clean, worktreeEntries: workingTree.entries,
    servicesStopped: false, containerRemoved: false, fixtureCleaned: false, exitCode: 1 };
  let before, after, dbStarted = false, report;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const run = (command, args, cwd = root) => {
    controller.signal.throwIfAborted();
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const entry = { child, output: '', error: '', exited: false, overflow: false };
    for (const [stream, key] of [[child.stdout, 'output'], [child.stderr, 'error']]) stream.on('data', value => {
      if (entry[key].length + value.length < 2_000_000) entry[key] += value;
      else entry.overflow = true;
    });
    child.on('message', message => { if (message?.blockedConnection) summary.blockedServiceConnections++; });
    entry.done = new Promise(ok => {
      child.once('error', () => { entry.exited = true; ok(1); });
      child.once('close', code => { entry.exited = true; ok(code ?? 1); });
    });
    children.push(entry); return entry;
  };
  const finish = async (entry, ms) => {
    const deadline = Date.now() + ms;
    while (!entry.exited) {
      controller.signal.throwIfAborted();
      if (Date.now() > deadline) throw Error(`Process timed out in ${summary.phase}`);
      await delay(200);
    }
    const code = await entry.done;
    if (code || entry.overflow) throw Error(`Process failed in ${summary.phase}: ${cleanError(entry.error || entry.output)}`);
    return entry.output;
  };
  const snapshotDatabase = async () => {
    const pool = await require('mysql2/promise').createConnection({ uri: env.DATABASE_URL, connectTimeout: 2000 });
    try {
      const [tables] = await pool.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME');
      const counts = {};
      for (const { name } of tables) {
        if (!/^[a-z_0-9]+$/.test(name)) throw Error('Unexpected fixture table');
        const [rows] = await pool.query(`SELECT COUNT(*) AS n FROM \`${name}\``); counts[name] = Number(rows[0].n);
      }
      return { tableCount: tables.length, migrationCount: counts.__drizzle_migrations, counts };
    } finally { await pool.end(); }
  };
  try {
    const copy = relative => {
      const from = join(root, relative), to = join(snapshot, relative), stat = lstatSync(from);
      if (stat.isSymbolicLink() || /^\.env(?:\.|$)/.test(basename(relative))) throw Error('Unexpected source input');
      if (stat.isDirectory()) {
        mkdirSync(to, { recursive: true, mode: 0o700 });
        for (const name of readdirSync(from).sort()) copy(join(relative, name));
      } else {
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        const bytes = readFileSync(from); writeFileSync(to, bytes, { mode: 0o600 });
        source.push({ path: relative, sha256: sha(bytes) });
      }
    };
    for (const path of ['package.json', 'package-lock.json', 'backend/package.json', 'backend/tsconfig.json',
      'backend/src', 'backend/drizzle', 'backend/drizzle.config.ts', 'backend/docker-compose.test.yml',
      'backend/tests/fixtures/browser-compatibility.ts', 'frontend/package.json', 'frontend/tsconfig.json',
      'frontend/vite.config.ts', 'frontend/postcss.config.js', 'frontend/tailwind.config.ts', 'frontend/index.html',
      'frontend/src', 'frontend/public', 'frontend/playwright.compatibility.config.ts',
      'frontend/e2e/browser-compatibility-real.spec.ts', 'scripts/run-browser-compatibility.mjs']) copy(path);
    for (const path of ['node_modules', 'frontend/node_modules', 'backend/node_modules']) {
      if (existsSync(join(root, path))) symlinkSync(join(root, path), join(snapshot, path), 'dir');
    }
    summary.baseline = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    writeJson(join(evidence, 'source-sha256.json'), { files: source });
    summary.phase = 'inventory';
    const installed = await inventory(); writeJson(join(evidence, 'inventory.json'), installed);
    const available = installed.browsers.filter(row => row.status === 'available').map(row => row.id);
    summary.available = available; summary.missing = installed.browsers.filter(row => row.status !== 'available');
    if (!available.length) throw Error('No browser can launch');
    env.COMPATIBILITY_PROJECTS = available.join(',');
    env.COMPATIBILITY_PROGRESS_PATH = join(evidence, 'progress.json');
    summary.phase = 'database-start'; dbStarted = true;
    await finish(run('docker', [...dockerArgs, 'up', '--detach', '--wait', 'mysql-test']), 120_000);
    // Docker health can turn green before the host forwarding socket is ready.
    const dbDeadline = Date.now() + 30_000;
    while (true) {
      try { await snapshotDatabase(); break; } catch {
        if (Date.now() > dbDeadline) throw Error('3307 database unavailable'); await delay(250);
      }
    }
    summary.phase = 'database-migrate';
    await finish(run(process.execPath, [join(root, 'node_modules/drizzle-kit/bin.cjs'), 'migrate'], join(snapshot, 'backend')), 120_000);
    before = await snapshotDatabase();
    if (before.tableCount !== 107 || before.migrationCount !== EXPECTED_MIGRATIONS
      || Object.entries(before.counts).some(([table, count]) => table !== '__drizzle_migrations' && count !== 0)) throw Error('Unexpected schema or fixture rows');
    summary.phase = 'frontend-build';
    await finish(run(process.execPath, ['--input-type=module', '-e',
      `const {build}=await import('vite');await build({envDir:false});`], join(snapshot, 'frontend')), 120_000);
    const assets = readdirSync(join(snapshot, 'frontend/dist'), { recursive: true }).filter(file => lstatSync(join(snapshot, 'frontend/dist', file)).isFile());
    writeJson(join(evidence, 'frontend-build-sha256.json'), { mode: 'production', files: assets.map(path => ({ path,
      sha256: sha(readFileSync(join(snapshot, 'frontend/dist', path))) })) });
    summary.frontendMode = 'production-build';
    summary.phase = 'services';
    const api = run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `const FIXTURE_PORT=8792,FIXTURE_PEERS=[3307,8792];${networkGuard}\nawait import('./src/index.ts');`], join(snapshot, 'backend'));
    const web = run(process.execPath, ['--input-type=module', '-e',
      `const FIXTURE_PORT=5192,FIXTURE_PEERS=[5192,8792];${networkGuard}\nconst {preview}=await import('vite');
      await preview({envDir:false,preview:{host:'127.0.0.1',port:5192,strictPort:true,open:false}});`], join(snapshot, 'frontend'));
    for (const url of ['http://127.0.0.1:8792/health/database', 'http://127.0.0.1:5192']) {
      const deadline = Date.now() + 60_000;
      while (true) {
        controller.signal.throwIfAborted();
        if (api.exited || web.exited || Date.now() > deadline) throw Error(`Service readiness failed: ${cleanError(api.error + web.error)}`);
        try { const response = await fetch(url, { signal: AbortSignal.timeout(1000) }); await response.body?.cancel(); if (response.ok) break; } catch { /* Readiness polling. */ }
        await delay(250);
      }
    }
    summary.phase = 'playwright';
    const tests = run(process.execPath, [join(root, 'node_modules/@playwright/test/cli.js'), 'test', '--config', 'playwright.compatibility.config.ts',
      '--output', output, '--global-timeout=1500000'], join(snapshot, 'frontend'));
    // Keep failed test reports; failure must not prevent cleanup or hide other engine outcomes.
    try { await finish(tests, 1_530_000); } catch (error) { summary.testError = cleanError(error.message); }
    if (tests.output && !tests.overflow) report = JSON.parse(tests.output);
    summary.report = report;
    summary.passedAvailable = Boolean(report?.status === 'passed' && report.errors.length === 0
      && report.tests.length === available.length * 2 && available.every(id => report.tests.filter(test => test.project === id).length === 2)
      && report.tests.every(test => test.status === 'passed' && test.retry === 0 && test.scenario?.completed.length === 9
        && test.scenario.fixtureCleaned && test.scenario.pageErrors === 0 && test.scenario.externalRequests === 0
        && test.scenario.screenshots.length === 3));
    summary.phase = 'complete';
  } catch (error) { summary.error = cleanError(error.message); }
  finally {
    for (const entry of children) if (!entry.exited && entry.child.pid) {
      try { process.kill(-entry.child.pid, 'SIGTERM'); } catch { /* Already stopped. */ }
    }
    await delay(500);
    for (const entry of children) if (entry.child.pid) {
      try { process.kill(-entry.child.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
    }
    await Promise.all(children.map(entry => entry.done));
    summary.servicesStopped = children.every(entry => entry.exited);
    if (before) {
      try {
        after = await snapshotDatabase(); summary.fixtureCleaned = JSON.stringify(before) === JSON.stringify(after);
      } catch (error) { summary.cleanupError = cleanError(error.message); }
    }
    if (dbStarted) {
      const down = spawnSync('docker', [...dockerArgs, 'down', '--timeout', '5'], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
      const remain = spawnSync('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`], { env, encoding: 'utf8', timeout: 10_000 });
      summary.containerRemoved = down.status === 0 && remain.status === 0 && remain.stdout.trim() === '';
    }
    summary.sourceDrift = source.filter(file => !existsSync(join(root, file.path)) || sha(readFileSync(join(root, file.path))) !== file.sha256).map(file => file.path);
    const artifactPattern = /^(chromium|firefox|webkit|chrome|msedge)-(1280|640)-(resources\.(csv|json|png)|annotation\.png|audit\.png)$/;
    const artifacts = existsSync(output) ? readdirSync(output, { recursive: true })
      .filter(path => artifactPattern.test(basename(path)) && lstatSync(join(output, path)).isFile())
      .map(path => ({ path: join('artifacts', path), bytes: lstatSync(join(output, path)).size,
        sha256: sha(readFileSync(join(output, path))) })) : [];
    summary.screenshotCount = artifacts.filter(file => file.path.endsWith('.png')).length;
    summary.downloadCount = artifacts.length - summary.screenshotCount;
    writeJson(join(evidence, 'artifact-sha256.json'), { files: artifacts });
    summary.passedAvailable &&= summary.fixtureCleaned && summary.servicesStopped && summary.containerRemoved
      && summary.sourceDrift.length === 0 && summary.blockedServiceConnections === 0 && !controller.signal.aborted
      && summary.worktreeClean
      && summary.screenshotCount === summary.available.length * 6 && summary.downloadCount === summary.available.length * 4;
    summary.completeRequestedMatrix = summary.passedAvailable && summary.missing.length === 0;
    summary.exitCode = summary.passedAvailable ? summary.completeRequestedMatrix ? 0 : 2 : 1;
    summary.finishedAt = new Date().toISOString();
    writeJson(join(evidence, 'handoff.json'), { before, after, containerProject: project, containerRemoved: summary.containerRemoved,
      servicesStopped: summary.servicesStopped, fixtureCleaned: summary.fixtureCleaned });
    rmSync(snapshot, { recursive: true, force: true });
    rmSync(join(evidence, 'vite-cache'), { recursive: true, force: true });
    writeJson(join(evidence, 'summary.json'), summary);
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`); process.exitCode = summary.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { process.stderr.write(`${cleanError(error.message)}\n`); process.exitCode = 1; });
}
