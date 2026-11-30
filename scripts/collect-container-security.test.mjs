import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as collector from './collect-container-security.mjs';
import { buildManifest, imageEvidenceDirectory, imageScanArgs, parseArguments, requireImageId, safeSummary, scannerEnvironment, sha256, validateReport, validateSbom } from './collect-container-security.mjs';

const imageId = `sha256:${'a'.repeat(64)}`;
const otherId = `sha256:${'b'.repeat(64)}`;
function fixture() {
  const identity = { imageId, os: 'linux', architecture: 'arm64' };
  const report = { SchemaVersion: 2, CreatedAt: '2026-09-19T20:00:00+08:00', ArtifactType: 'container_image', Metadata: { ImageID: imageId, OS: { Family: 'alpine', Name: '3.23' }, ImageConfig: { os: 'linux', architecture: 'arm64', config: { Env: ['SENSITIVE_PLACEHOLDER=not-for-summary'] } } }, Results: [{ Class: 'os-pkgs', Type: 'alpine', Packages: [{ Name: 'libtest', Version: '1' }], Vulnerabilities: [{ VulnerabilityID: 'CVE-2099-0001', PkgName: 'libtest', InstalledVersion: '1', FixedVersion: '2', Severity: 'HIGH' }, { VulnerabilityID: 'CVE-2099-0002', PkgName: 'libtest', InstalledVersion: '1', Severity: 'CRITICAL' }] }] };
  const sbom = { bomFormat: 'CycloneDX', specVersion: '1.7', metadata: { component: { type: 'container', properties: [{ name: 'aquasecurity:trivy:ImageID', value: imageId }] } }, components: [{ type: 'library', name: 'libtest' }] };
  return { identity, report, sbom, reportBytes: Buffer.from(JSON.stringify(report)), sbomBytes: Buffer.from(JSON.stringify(sbom)), scannedAt: '2026-09-19T12:00:00Z', scannerVersion: '0.69.0', databaseUpdatedAt: '2026-09-19T01:00:00Z' };
}

test('rejects tags, short IDs, shell expressions and uppercase identifiers', () => {
  for (const value of ['redis:8-alpine', 'abc123', `sha256:${'A'.repeat(64)}`, `${imageId};true`, '', undefined]) assert.throws(() => requireImageId(value));
  assert.equal(requireImageId(imageId), imageId);
});

test('scan arguments preserve all severities, installed packages and unfixed vulnerabilities', () => {
  const args = imageScanArgs({ imageId, cacheDir: '/cache', configFile: '/empty/config', ignoreFile: '/empty/ignore', reportFile: '/private/report.json' });
  assert.equal(args.at(-1), imageId);
  assert.equal(args[args.indexOf('--scanners') + 1], 'vuln');
  assert.ok(args.includes('--list-all-pkgs'));
  assert.equal(args[args.indexOf('--image-src') + 1], 'docker');
  assert.equal(args[args.indexOf('--severity') + 1], 'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL');
  assert.ok(args.includes('--ignore-unfixed=false'));
  assert.equal(args[args.indexOf('--ignorefile') + 1], '/empty/ignore');
  for (const flag of ['--skip-files', '--skip-dirs', '--server', '--ignore-status']) assert.ok(!args.includes(flag));
});

test('ambient scanner filters, model keys and application env never enter child process', () => {
  const env = scannerEnvironment({ PATH: '/bin', HOME: '/home/test', DOCKER_HOST: 'unix:///docker.sock', TRIVY_SEVERITY: 'LOW', TRIVY_SERVER: 'https://example.test', TRIVY_IGNORE_UNFIXED: 'true', DATABASE_URL: 'test-only-placeholder-not-a-provider-key', OPENAI_API_KEY: 'test-only-placeholder-not-a-provider-key' });
  assert.deepEqual(env, { PATH: '/bin', DOCKER_HOST: 'unix:///docker.sock', LANG: 'C.UTF-8' });
});

test('requires matching report identity/platform and real OS package inventory', () => {
  const { report, identity } = fixture();
  assert.equal(validateReport(report, identity), report);
  assert.throws(() => validateReport(report, { ...identity, imageId: otherId }), /image_id_mismatch/);
  assert.throws(() => validateReport(report, { ...identity, architecture: 'amd64' }), /platform_mismatch/);
  assert.throws(() => validateReport({ ...report, Results: [] }, identity), /empty_os_inventory/);
  assert.throws(() => validateReport({ ...report, CreatedAt: null }, identity), /invalid_report_time/);
  assert.throws(() => validateReport({ ...report, ArtifactType: 'filesystem' }, identity), /invalid_vulnerability_report/);
  const invalid = structuredClone(report);
  invalid.Results[0].Vulnerabilities[0].Severity = 'MISSING';
  assert.throws(() => validateReport(invalid, identity), /invalid_vulnerability/);
});

test('SBOM must be nonempty and bind precisely once to scanned Docker config ID', () => {
  const { sbom } = fixture();
  assert.equal(validateSbom(sbom, imageId), sbom);
  assert.throws(() => validateSbom(sbom, otherId), /image_id_mismatch/);
  assert.throws(() => validateSbom({ ...sbom, components: [] }, imageId), /empty_or_invalid/);
  assert.throws(() => validateSbom({ ...sbom, specVersion: '9.0' }, imageId), /empty_or_invalid/);
  const duplicate = structuredClone(sbom);
  duplicate.metadata.component.properties.push({ name: 'aquasecurity:trivy:ImageID', value: otherId });
  assert.throws(() => validateSbom(duplicate, imageId), /image_id_mismatch/);
});

test('manifest hashes the exact artifact bytes and records the actual DB timestamp', () => {
  const value = fixture();
  const manifest = buildManifest(value);
  assert.equal(manifest.format, 'subject-agent.container-security.v1');
  assert.equal(manifest.scanner.databaseUpdatedAt, value.databaseUpdatedAt);
  assert.deepEqual(manifest.artifacts.vulnerabilities, { file: 'vulnerabilities.json', sha256: sha256(value.reportBytes) });
  assert.deepEqual(manifest.artifacts.sbom, { file: 'sbom.cdx.json', sha256: sha256(value.sbomBytes) });
  assert.throws(() => buildManifest({ ...value, reportBytes: Buffer.from('{}') }), /report_bytes_mismatch/);
  assert.throws(() => buildManifest({ ...value, sbomBytes: Buffer.from('{}') }), /sbom_bytes_mismatch/);
  assert.throws(() => buildManifest({ ...value, databaseUpdatedAt: null }), /invalid_database_time/);
  assert.throws(() => buildManifest({ ...value, scannerVersion: '' }), /invalid_scanner_version/);
});

test('public summary includes fixable and unfixed critical findings without image ENV', () => {
  const value = fixture();
  const summary = safeSummary(buildManifest(value), value.report, value.sbom);
  assert.equal(summary.countsInformationalOnly.HIGH, 1);
  assert.equal(summary.countsInformationalOnly.CRITICAL, 1);
  assert.equal(summary.highCritical.length, 2);
  assert.equal(summary.highCritical[1].fixedVersion, null);
  assert.ok(!JSON.stringify(summary).includes('SENSITIVE_PLACEHOLDER'));
  assert.ok(!JSON.stringify(summary).includes('ImageConfig'));
  assert.notEqual(summary.releaseDecision, 'pass');
});

test('a zero summary is only derived from a complete validated report', () => {
  const value = fixture();
  delete value.report.Results[0].Vulnerabilities;
  value.reportBytes = Buffer.from(JSON.stringify(value.report));
  assert.equal(safeSummary(buildManifest(value), value.report, value.sbom).countsInformationalOnly.CRITICAL, 0);
  assert.throws(() => buildManifest({ ...value, report: {} }));
});

test('CLI refuses unknown/filter options and duplicate image arguments', () => {
  assert.deepEqual(parseArguments(['scan', '--image', imageId, '--name', 'backend']), { image: imageId, name: 'backend' });
  for (const args of [['scan', '--image', imageId, '--severity', 'LOW'], ['scan', '--image', imageId, '--image', otherId], ['scan', '--image'], ['scan', '--image', 'latest']]) assert.throws(() => parseArguments(args));
});

test('deployment evidence root deduplicates by full image ID and contains no tags', () => {
  assert.equal(imageEvidenceDirectory('/private/evidence', imageId), `/private/evidence/${'a'.repeat(64)}`);
  assert.throws(() => imageEvidenceDirectory('/private/evidence', '../../other'));
  assert.equal(parseArguments(['scan', '--image', imageId, '--name', 'backend', '--output', '/private/evidence']).output, '/private/evidence');
});

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'container-summary-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// No child processes: emulate only scanner output files and command return values.
function fakeScanner(failAt) {
  const calls = [];
  const value = fixture();
  const run = async (executable, args, cwd, filename) => {
    const phase = path.basename(filename);
    calls.push(phase);
    if (phase === failAt) throw new Error('SENSITIVE_PLACEHOLDER private scanner diagnostic');
    if (phase === 'inspect-command.private.json') return JSON.stringify([{ Id: imageId, Os: 'linux', Architecture: 'arm64' }]);
    if (phase === 'scanner-version.private.json') return JSON.stringify({ Version: value.scannerVersion });
    if (phase === 'database-update.private.json') {
      const db = path.join(args[args.indexOf('--cache-dir') + 1], 'db');
      await mkdir(db, { recursive: true });
      await writeFile(path.join(db, 'metadata.json'), JSON.stringify({ UpdatedAt: value.databaseUpdatedAt }));
      return '';
    }
    if (phase === 'scan.private.json' || phase === 'convert.private.json') {
      await writeFile(args[args.indexOf('--output') + 1], phase === 'scan.private.json' ? value.reportBytes : value.sbomBytes);
      return '';
    }
    assert.fail(`Unexpected fake scanner phase: ${phase}`);
  };
  return { run, calls };
}

test('summary destination defaults to the UTC date, not the local calendar day', () => {
  const root = path.resolve('/project');
  assert.equal(collector.summaryOutputDirectory(undefined, { root, now: new Date('2026-09-25T00:30:00+08:00') }),
    path.join(root, 'qa/evidence/container-security-20260924'));
  assert.equal(collector.summaryOutputDirectory(undefined, { root, now: new Date('2027-01-01T00:00:00Z') }),
    path.join(root, 'qa/evidence/container-security-20270101'));
});

test('summary CLI accepts a separate directory and rejects missing, duplicate or escaping paths', () => {
  const directory = 'qa/evidence/container-security-candidate';
  const base = ['scan', '--image', imageId, '--name', 'backend'];
  assert.deepEqual(parseArguments([...base, '--output', '/private/evidence', '--summary-output', directory]),
    { image: imageId, name: 'backend', output: '/private/evidence', 'summary-output': directory });
  assert.equal(collector.summaryOutputDirectory(directory, { root: '/project' }), `/project/${directory}`);
  assert.equal(collector.summaryOutputDirectory(`/project/${directory}`, { root: '/project' }), `/project/${directory}`);
  for (const args of [[...base, '--summary-output'], [...base, '--summary-output', directory, '--summary-output', directory]]) {
    assert.throws(() => parseArguments(args), /invalid_arguments/);
  }
  for (const value of ['', ' ', 'qa/evidence', 'qa/evidence-other/daily', '.runtime/private',
    'qa/evidence/../../../escape', '/outside/summary', 'qa/evidence/bad\0path']) {
    assert.throws(() => collector.summaryOutputDirectory(value, { root: '/project' }), /invalid_summary_output/);
  }
});

test('default success and failure summaries stay in the run-start UTC directory across midnight', async t => {
  const root = await temporaryRoot(t);
  const options = { image: imageId, name: 'backend' };
  const crossingMidnight = () => {
    let count = 0;
    return () => new Date(count++ === 0 ? '2026-09-24T23:59:59.999Z' : '2026-09-25T00:00:01Z');
  };
  const success = await collector.scan(options, { root, run: fakeScanner().run, now: crossingMidnight() });
  const failure = await collector.scan(options, { root, run: fakeScanner('scan.private.json').run, now: crossingMidnight() });
  assert.equal(success.status, 'collected');
  assert.equal(failure.status, 'failed');
  for (const result of [success, failure]) assert.equal(path.dirname(result.summary), 'qa/evidence/container-security-20260924');
  const passed = JSON.parse(await readFile(path.join(root, success.summary)));
  assert.equal(passed.scannedAt, '2026-09-25T00:00:01.000Z');
  assert.equal(passed.countsInformationalOnly.HIGH, 1);
  assert.equal(passed.releaseDecision, 'requires_raw_report_policy_validation');
  const failed = JSON.parse(await readFile(path.join(root, failure.summary)));
  assert.equal(failed.failedAt, '2026-09-25T00:00:01.000Z');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.stage, 'image_scan');
  assert.equal(failed.releaseDecision, 'incomplete_evidence');
  assert.equal(failed.countsInformationalOnly, undefined);
  assert.ok(!JSON.stringify(failed).includes('SENSITIVE_PLACEHOLDER'));
  assert.ok((await readFile(path.join(root, failure.privateDirectory, 'failure.private.json'), 'utf8')).includes('SENSITIVE_PLACEHOLDER'));
  assert.equal(path.dirname(success.manifest), `.runtime/container-security/evidence/${'a'.repeat(64)}`);
});

test('explicit summaries share one directory while raw reports and previous evidence are preserved', async t => {
  const root = await temporaryRoot(t);
  const history = path.join(root, 'qa/evidence/container-security-20260919');
  await mkdir(history, { recursive: true });
  await writeFile(path.join(history, 'existing.summary.json'), 'historical evidence\n');
  const summaryOutput = 'qa/evidence/container-security-20260924-review';
  const options = { image: imageId, name: 'backend', output: path.join(root, 'private-reports'), 'summary-output': summaryOutput };
  const now = () => new Date('2026-09-24T12:00:00Z');
  const success = await collector.scan(options, { root, run: fakeScanner().run, now });
  assert.equal(success.status, 'collected');
  const original = await readFile(path.join(root, success.summary));
  const manifest = await readFile(path.join(root, success.manifest));
  assert.equal(path.dirname(success.manifest), `private-reports/${'a'.repeat(64)}`);
  // Reusing a raw image directory must fail, leaving its previous manifest intact.
  const duplicate = await collector.scan(options, { root, run: fakeScanner().run, now });
  assert.equal(duplicate.status, 'failed');
  assert.notEqual(duplicate.summary, success.summary);
  assert.deepEqual(await readFile(path.join(root, success.manifest)), manifest);
  assert.deepEqual(await readFile(path.join(root, success.summary)), original);
  const second = await collector.scan({ ...options, output: path.join(root, 'other-private-reports') }, { root, run: fakeScanner().run, now });
  assert.equal(second.status, 'collected');
  assert.notEqual(second.summary, success.summary);
  for (const result of [success, duplicate, second]) assert.equal(path.dirname(result.summary), summaryOutput);
  assert.equal((await readdir(path.join(root, summaryOutput))).length, 3);
  assert.equal(await readFile(path.join(history, 'existing.summary.json'), 'utf8'), 'historical evidence\n');
  assert.deepEqual(await readdir(history), ['existing.summary.json']);
  assert.ok(!original.toString().includes('SENSITIVE_PLACEHOLDER'));
});

test('raw evidence may use a private directory outside the source tree', async t => {
  const root = await temporaryRoot(t);
  const privateParent = await temporaryRoot(t);
  const output = path.join(privateParent, 'candidate-evidence');
  const result = await collector.scan({ image: imageId, name: 'backend', output },
    { root, run: fakeScanner().run, now: () => new Date('2026-10-04T08:00:00Z') });

  assert.equal(result.status, 'collected');
  const evidence = imageEvidenceDirectory(output, imageId);
  assert.deepEqual((await readdir(evidence)).sort(),
    ['manifest.json', 'sbom.cdx.json', 'vulnerabilities.json']);
  assert.equal(JSON.parse(await readFile(path.join(evidence, 'manifest.json'))).imageId, imageId);
});

test('raw evidence refuses an existing non-private external directory', async t => {
  const root = await temporaryRoot(t);
  const privateParent = await temporaryRoot(t);
  const output = path.join(privateParent, 'public-evidence');
  await mkdir(output, { mode: 0o755 });
  await chmod(output, 0o755);
  await assert.rejects(collector.scan({ image: imageId, name: 'backend', output },
    { root, run: fakeScanner().run, now: () => new Date('2026-10-04T08:00:00Z') }), /unsafe_private_directory/);
  assert.equal((await readdir(output)).length, 0);
});

test('a colliding summary filename is never overwritten and cannot publish a manifest', async t => {
  const root = await temporaryRoot(t);
  const directory = 'qa/evidence/container-security-20260924';
  const fake = fakeScanner();
  let existing;
  const run = async (executable, args, cwd, filename) => {
    if (path.basename(filename) === 'inspect-command.private.json') {
      existing = path.join(root, directory, `${path.basename(path.dirname(cwd))}.summary.json`);
      await writeFile(existing, 'previous summary must survive\n', { flag: 'wx' });
    }
    return fake.run(executable, args, cwd, filename);
  };
  const result = await collector.scan({ image: imageId, name: 'backend', 'summary-output': directory }, { root, run });
  assert.equal(result.status, 'failed');
  assert.equal(await readFile(existing, 'utf8'), 'previous summary must survive\n');
  assert.equal(path.dirname(result.summary), directory);
  assert.equal(JSON.parse(await readFile(path.join(root, result.summary))).status, 'failed');
  await assert.rejects(readFile(path.join(root, '.runtime/container-security/evidence', 'a'.repeat(64), 'manifest.json')), { code: 'ENOENT' });
});

test('failed scans at each command stage emit only sanitized summaries in the explicit directory', async t => {
  const phases = { 'inspect-command.private.json': 'inspect', 'scanner-version.private.json': 'scanner_version',
    'database-update.private.json': 'database_update', 'scan.private.json': 'image_scan', 'convert.private.json': 'sbom_generation' };
  for (const [phase, stage] of Object.entries(phases)) await t.test(stage, async t => {
    const root = await temporaryRoot(t);
    const result = await collector.scan({ image: imageId, name: 'backend', 'summary-output': path.join(root, 'qa/evidence/chosen') },
      { root, run: fakeScanner(phase).run });
    assert.equal(result.status, 'failed');
    assert.equal(path.dirname(result.summary), 'qa/evidence/chosen');
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(root, result.summary)))).sort(),
      ['failedAt', 'format', 'imageId', 'releaseDecision', 'stage', 'status']);
    assert.equal(JSON.parse(await readFile(path.join(root, result.summary))).stage, stage);
    await assert.rejects(readFile(path.join(root, '.runtime/container-security/evidence', 'a'.repeat(64), 'manifest.json')), { code: 'ENOENT' });
  });
});

test('invalid filesystem destinations are rejected before any scanner command', async t => {
  for (const entry of ['qa', 'qa/evidence', 'qa/evidence/linked', 'qa/evidence/parent']) await t.test(`symlink ${entry}`, async t => {
    const root = await temporaryRoot(t);
    const outside = await temporaryRoot(t);
    const link = path.join(root, entry);
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(outside, link, 'dir');
    const summaryOutput = entry === 'qa/evidence/parent' ? `${entry}/daily` : 'qa/evidence/linked';
    const fake = fakeScanner();
    await assert.rejects(collector.scan({ image: imageId, name: 'backend', 'summary-output': summaryOutput }, { root, run: fake.run }), /invalid_summary_output/);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(await readdir(outside), []);
  });
  await t.test('existing file', async t => {
    const root = await temporaryRoot(t);
    const target = path.join(root, 'qa/evidence/chosen');
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'unchanged');
    const fake = fakeScanner();
    await assert.rejects(collector.scan({ image: imageId, name: 'backend', 'summary-output': target }, { root, run: fake.run }), /invalid_summary_output/);
    assert.deepEqual(fake.calls, []);
    assert.equal(await readFile(target, 'utf8'), 'unchanged');
  });
  await t.test('raw and summary directories must not overlap', async t => {
    const root = await temporaryRoot(t);
    const directory = 'qa/evidence/chosen';
    const fake = fakeScanner();
    for (const output of ['qa/evidence', directory, `${directory}/private`]) {
      await assert.rejects(collector.scan({ image: imageId, name: 'backend', output: path.join(root, output), 'summary-output': directory },
        { root, run: fake.run }), /overlapping_evidence_directories/);
    }
    assert.deepEqual(fake.calls, []);
  });
  await t.test('runtime evidence root symlink', async t => {
    const root = await temporaryRoot(t);
    const outside = await temporaryRoot(t);
    await mkdir(path.join(root, '.runtime'), { recursive: true });
    await symlink(outside, path.join(root, '.runtime/container-security'), 'dir');
    const fake = fakeScanner();
    await assert.rejects(collector.scan({ image: imageId, name: 'backend' }, { root, run: fake.run }), /unsafe_private_directory/);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(await readdir(outside), []);
  });
});
