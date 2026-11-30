import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const imageId = process.argv[2];
const builtFrontend = process.argv[3] === '--built-frontend';
if ((process.argv.length !== 3 && !(process.argv.length === 4 && builtFrontend)) || !/^sha256:[a-f0-9]{64}$/.test(imageId ?? '')) {
  throw Error('Usage: node scripts/verify-nginx-candidate.mjs sha256:<exact-local-image-id> [--built-frontend]');
}
const runtime = path.join(root, '.runtime/nginx-candidate');
await mkdir(runtime, { recursive: true, mode: 0o700 });
const output = await mkdtemp(path.join(runtime, 'run-'));
const prefix = `subject-nginx-${randomBytes(6).toString('hex')}`;
const network = `${prefix}-network`;
const owned = [];
const summary = { imageId, scope: 'Gateway contracts with synthetic upstream; not backend business acceptance',
  builtFrontend, startedAt: new Date().toISOString(), checks: [], passed: false, cleaned: false };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let networkCreated = false, browser;

async function docker(args, raw = false) {
  return await new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [], errors = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', bytes => chunks.push(bytes));
    child.stderr.on('data', bytes => errors.push(bytes));
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(Error(`docker ${args[0]} failed (${code}): ${Buffer.concat(errors).toString().slice(0, 1500)}`));
      else {
        const output = Buffer.concat(args[0] === 'logs' ? [...chunks, ...errors] : chunks).toString();
        resolve(raw ? output : output.trim());
      }
    });
  });
}

async function check(name, fn) {
  try { await fn(); summary.checks.push({ name, passed: true }); }
  catch (error) { summary.checks.push({ name, passed: false, error: error.message }); throw error; }
}

// Oversized bodies are rejected before transmission, keeping the probe bounded.
function rejectOversize(baseUrl, route, bytes) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(route, baseUrl), { method: 'POST',
      headers: { 'Content-Length': String(bytes), Expect: '100-continue' }, timeout: 5000 }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    req.on('continue', () => { req.destroy(); reject(Error('Oversized body unexpectedly accepted')); });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(Error('Upload limit probe timed out')));
    req.flushHeaders();
  });
}

try {
  const identity = JSON.parse(await docker(['image', 'inspect', imageId]))[0];
  assert.equal(identity.Id, imageId);
  summary.platform = `${identity.Os}/${identity.Architecture}`;
  const nodeId = await docker(['image', 'inspect', 'node:24-alpine', '--format', '{{.Id}}']);
  assert.match(nodeId, /^sha256:[a-f0-9]{64}$/);
  summary.upstreamImageId = nodeId;
  const config = path.join(root, 'deploy/nginx.conf');
  summary.nginxConfigSha256 = sha(await readFile(config));
  const dist = path.join(root, 'frontend/dist');
  const readBuiltFile = async file => Buffer.from(await docker(['run', '--rm', '--pull=never',
    '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
    '--pids-limit=64', '--user=101:101', '--entrypoint=cat', imageId, file], true));
  const index = builtFrontend ? await readBuiltFile('/usr/share/nginx/html/index.html') : await readFile(path.join(dist, 'index.html'));
  if (builtFrontend) assert.equal(sha(await readBuiltFile('/etc/nginx/conf.d/default.conf')), summary.nginxConfigSha256,
    'Built image nginx configuration differs from source');
  summary.frontendIndexSha256 = sha(index);
  const asset = index.toString().match(/(?:src|href)="(\/assets\/[^\"]+\.js)"/)?.[1];
  assert.ok(asset, 'Build frontend before this gateway verification');
  const upstream = path.join(output, 'upstream.mjs');
  await writeFile(upstream, `import http from 'node:http';
http.createServer((req,res)=>{
 if(req.url==='/api/stream-probe'){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
  res.write('data: first\\n\\n');setTimeout(()=>res.end('data: last\\n\\n'),1500);return;
 }
 let bytes=0;req.on('data',chunk=>bytes+=chunk.length);req.on('end',()=>{
  res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify({path:req.url,bytes,clientIp:req.headers['x-subject-agent-client-ip']}));
 });
}).listen(8787,'0.0.0.0');\n`, { flag: 'wx', mode: 0o644 });
  // Docker internal networks suppress published ports; disable egress NAT on this owned bridge instead.
  await docker(['network', 'create', '--opt', 'com.docker.network.bridge.enable_ip_masquerade=false',
    '--label', `subject-agent.verification=${prefix}`, network]);
  networkCreated = true;
  const backend = `${prefix}-backend`;
  owned.push(backend);
  await docker(['run', '-d', '--pull=never', '--name', backend, '--network', network, '--network-alias', 'backend',
    '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--pids-limit=64', '--user=1000:1000',
    '--mount', `type=bind,src=${upstream},dst=/probe.mjs,readonly`, nodeId, 'node', '/probe.mjs']);
  const gateway = `${prefix}-gateway`;
  owned.push(gateway);
  const gatewayArgs = ['run', '-d', '--pull=never', '--name', gateway, '--network', network,
    '-p', '127.0.0.1::80', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
    '--pids-limit=64', '--user=101:101', '--tmpfs', '/var/cache/nginx:rw,nosuid,nodev,mode=1777',
    '--tmpfs', '/var/run:rw,nosuid,nodev,mode=1777',
    ...(!builtFrontend ? ['--mount', `type=bind,src=${config},dst=/etc/nginx/conf.d/default.conf,readonly`,
      '--mount', `type=bind,src=${dist},dst=/usr/share/nginx/html,readonly`] : []),
    '--entrypoint', 'nginx', imageId, '-g', 'daemon off;'];
  await docker(gatewayArgs);
  const mapping = await docker(['port', gateway, '80/tcp']);
  assert.match(mapping, /^127\.0\.0\.1:\d+$/);
  const baseUrl = `http://${mapping}`;
  summary.boundToLoopback = true;
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { if ((await fetch(baseUrl, { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } }
    catch { /* Container startup is bounded independently of request failures. */ }
    await delay(200);
  }
  assert.ok(ready, 'Candidate gateway did not become ready');
  await check('nginx-config', async () => { await docker(['exec', gateway, 'nginx', '-t']); });
  summary.nginxVersion = await docker(['exec', gateway, 'sh', '-c', 'nginx -v 2>&1']);
  await check('spa-route-and-security-headers', async () => {
    const response = await fetch(`${baseUrl}/resources?gateway-probe=1`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), index.toString());
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('server'), 'nginx');
  });
  await check('static-cache-and-missing-assets', async () => {
    const response = await fetch(new URL(asset, baseUrl));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /immutable/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${baseUrl}/assets/gateway-probe-missing.js`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/.env`)).status, 403);
  });
  await check('api-auth-health-and-client-ip', async () => {
    for (const [route, expected] of [['/trpc/probe', '/trpc/probe'], ['/auth/probe', '/auth/probe'],
      ['/api-health/ready', '/health/ready'], ['/api/research-word/versions/probe', '/api/research-word/versions/probe']]) {
      const response = await fetch(new URL(route, baseUrl), { headers: { 'X-Subject-Agent-Client-IP': '198.51.100.42' } });
      assert.equal(response.status, 200);
      const body = await response.json(); assert.equal(body.path, expected);
      if (!route.startsWith('/api-health/')) { assert.ok(body.clientIp); assert.notEqual(body.clientIp, '198.51.100.42'); }
    }
  });
  await check('streaming-before-response-end', async () => {
    const response = await fetch(`${baseUrl}/api/stream-probe`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), 'data: first\n\n');
    let rest = ''; for (;;) { const next = await reader.read(); if (next.done) break; rest += new TextDecoder().decode(next.value); }
    assert.equal(rest, 'data: last\n\n');
  });
  await check('scoped-upload-limits', async () => {
    const mib = 1024 * 1024;
    for (const [route, limit] of [['/api/research-ingestions/upload', 64], ['/api/research-word/import', 32],
      ['/api/research-images/upload', 25], ['/api/expert-avatar/upload', 5]]) {
      const response = await fetch(`${baseUrl}${route}`, { method: 'POST', body: Buffer.alloc(2 * mib + 128), signal: AbortSignal.timeout(15_000) });
      assert.equal(response.status, 200, route);
      assert.equal((await response.json()).bytes, 2 * mib + 128);
      assert.equal(await rejectOversize(baseUrl, route, limit * mib + 1), 413, route);
    }
    assert.equal(await rejectOversize(baseUrl, '/trpc/probe', 2 * mib + 1), 413);
    assert.equal(await rejectOversize(baseUrl, '/api/probe', 2 * mib + 1), 413);
  });
  await check('production-bundle-browser', async () => {
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(root, '.runtime/browser-compatibility/browsers');
    const { chromium } = createRequire(path.join(root, 'package.json'))('@playwright/test');
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      if (new URL(route.request().url()).origin !== baseUrl) await route.abort();
      else await route.continue();
    });
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.locator('input[type="password"]').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(output, 'gateway-login.png'), fullPage: true });
    assert.deepEqual(errors, []);
    summary.browserVersion = browser.version();
    await context.close();
  });
  assert.equal(sha(await readFile(config)), summary.nginxConfigSha256, 'Nginx configuration changed during verification');
  if (!builtFrontend) assert.equal(sha(await readFile(path.join(dist, 'index.html'))), summary.frontendIndexSha256, 'Frontend build changed during verification');
  summary.passed = true;
} catch (error) {
  summary.error = String(error.message).slice(0, 2000);
  for (const name of owned) {
    try {
      const logs = await docker(['logs', '--tail', '30', name]);
      await writeFile(path.join(output, `${name}.log`), logs, { mode: 0o600 });
      const state = await docker(['inspect', '--format', '{{json .State}}', name]);
      summary.containerStates ??= {};
      summary.containerStates[name] = JSON.parse(state);
    } catch { /* Keep the original failure if the container never started. */ }
  }
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch { summary.passed = false; process.exitCode = 1; }
  const cleanupErrors = [];
  for (const name of owned.reverse()) {
    try { await docker(['rm', '-f', name]); } catch (error) { cleanupErrors.push(error.message); }
  }
  if (networkCreated) { try { await docker(['network', 'rm', network]); } catch (error) { cleanupErrors.push(error.message); } }
  summary.cleaned = cleanupErrors.length === 0;
  if (!summary.cleaned) { summary.cleanupErrors = cleanupErrors; summary.passed = false; process.exitCode = 1; }
  summary.completedAt = new Date().toISOString();
  await writeFile(path.join(output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify({ output: path.relative(root, output), ...summary })}\n`);
}
