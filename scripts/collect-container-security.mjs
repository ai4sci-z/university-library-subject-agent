import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const DB_REPOSITORIES = ['ghcr.io/aquasecurity/trivy-db:2', 'mirror.gcr.io/aquasec/trivy-db:2'];

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function requireImageId(value) {
  if (!IMAGE_ID.test(value ?? '')) throw new Error('exact_image_id_required');
  return value;
}

export function imageEvidenceDirectory(outputRoot, imageId) {
  return path.join(path.resolve(outputRoot), requireImageId(imageId).slice('sha256:'.length));
}

function withinDirectory(parent, directory) {
  const relative = path.relative(parent, directory);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function summaryOutputDirectory(output, { root = ROOT, now = new Date() } = {}) {
  if (output !== undefined && (typeof output !== 'string' || !output.trim() || output.includes('\0'))) throw new Error('invalid_summary_output');
  const evidenceRoot = path.resolve(root, 'qa/evidence');
  const directory = path.resolve(root, output ?? `qa/evidence/container-security-${now.toISOString().slice(0, 10).replaceAll('-', '')}`);
  if (directory === evidenceRoot || !withinDirectory(evidenceRoot, directory)) throw new Error('invalid_summary_output');
  return directory;
}

async function prepareSummaryDirectory(directory, root) {
  summaryOutputDirectory(directory, { root });
  let current = path.resolve(root);
  for (const component of path.relative(current, directory).split(path.sep)) {
    current = path.join(current, component);
    try { await mkdir(current, { mode: 0o755 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('invalid_summary_output');
  }
}

async function writeScanSummary(directory, filename, summary, root) {
  await prepareSummaryDirectory(directory, root);
  const file = path.join(directory, filename);
  await writeFile(file, `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' });
  return path.relative(root, file);
}

function requireTime(value, label) {
  if (!ISO_TIME.test(value ?? '') || !Number.isFinite(Date.parse(value))) throw new Error(label);
  return value;
}

export function scannerEnvironment(env = process.env) {
  const safe = {};
  for (const key of ['PATH', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (env[key]) safe[key] = env[key];
  }
  safe.LANG = 'C.UTF-8';
  return safe;
}

export function imageScanArgs({ imageId, cacheDir, configFile, ignoreFile, reportFile }) {
  requireImageId(imageId);
  return ['image', '--cache-dir', cacheDir, '--config', configFile, '--image-src', 'docker',
    '--scanners', 'vuln', '--list-all-pkgs', '--ignorefile', ignoreFile,
    '--ignore-unfixed=false', '--severity', 'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL',
    '--skip-db-update', '--offline-scan', '--no-progress',
    '--timeout', '15m', '--format', 'json', '--output', reportFile, imageId];
}

export function validateReport(report, identity) {
  requireImageId(identity.imageId);
  if (report?.SchemaVersion !== 2 || report?.ArtifactType !== 'container_image') throw new Error('invalid_vulnerability_report');
  if (typeof report.CreatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(report.CreatedAt) || !Number.isFinite(Date.parse(report.CreatedAt))) throw new Error('invalid_report_time');
  if (report.Metadata?.ImageID !== identity.imageId) throw new Error('report_image_id_mismatch');
  if (report.Metadata?.ImageConfig?.os !== identity.os || report.Metadata?.ImageConfig?.architecture !== identity.architecture) throw new Error('report_platform_mismatch');
  if (!report.Metadata?.OS?.Family || !Array.isArray(report.Results)) throw new Error('missing_os_inventory');
  if (!report.Results.some(result => result.Class === 'os-pkgs' && Array.isArray(result.Packages) && result.Packages.length > 0)) throw new Error('empty_os_inventory');
  for (const result of report.Results) {
    if (result.Vulnerabilities !== undefined && !Array.isArray(result.Vulnerabilities)) throw new Error('invalid_vulnerabilities');
    for (const vulnerability of result.Vulnerabilities ?? []) {
      if (!vulnerability.VulnerabilityID || !vulnerability.PkgName || !['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(vulnerability.Severity)) throw new Error('invalid_vulnerability');
    }
  }
  return report;
}

export function sbomImageIds(sbom) {
  return (sbom?.metadata?.component?.properties ?? [])
    .filter(property => property.name === 'aquasecurity:trivy:ImageID')
    .map(property => property.value);
}

export function validateSbom(sbom, imageId) {
  requireImageId(imageId);
  if (sbom?.bomFormat !== 'CycloneDX' || !['1.4', '1.5', '1.6', '1.7'].includes(sbom.specVersion)
    || sbom.metadata?.component?.type !== 'container' || !Array.isArray(sbom.components) || sbom.components.length === 0) throw new Error('empty_or_invalid_sbom');
  const bindings = sbomImageIds(sbom);
  if (bindings.length !== 1 || bindings[0] !== imageId) throw new Error('sbom_image_id_mismatch');
  return sbom;
}

export function buildManifest({ identity, scannedAt, scannerVersion, databaseUpdatedAt, report, sbom, reportBytes, sbomBytes }) {
  validateReport(report, identity);
  validateSbom(sbom, identity.imageId);
  if (JSON.stringify(JSON.parse(reportBytes.toString())) !== JSON.stringify(report)) throw new Error('report_bytes_mismatch');
  if (JSON.stringify(JSON.parse(sbomBytes.toString())) !== JSON.stringify(sbom)) throw new Error('sbom_bytes_mismatch');
  if (typeof scannerVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(scannerVersion)) throw new Error('invalid_scanner_version');
  return {
    format: 'subject-agent.container-security.v1',
    imageId: identity.imageId, os: identity.os, architecture: identity.architecture,
    scannedAt: requireTime(scannedAt, 'invalid_scan_time'),
    scanner: { name: 'trivy', version: scannerVersion, databaseUpdatedAt: requireTime(databaseUpdatedAt, 'invalid_database_time') },
    artifacts: {
      vulnerabilities: { file: 'vulnerabilities.json', sha256: sha256(reportBytes) },
      sbom: { file: 'sbom.cdx.json', sha256: sha256(sbomBytes) },
    },
  };
}

export function safeSummary(manifest, report, sbom) {
  const counts = { UNKNOWN: 0, LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  const findings = [];
  for (const result of report.Results) {
    for (const item of result.Vulnerabilities ?? []) {
      counts[item.Severity] += 1;
      if (['HIGH', 'CRITICAL'].includes(item.Severity)) findings.push({
        id: item.VulnerabilityID, severity: item.Severity, packageType: result.Type,
        package: item.PkgName, installedVersion: item.InstalledVersion,
        fixedVersion: item.FixedVersion || null, status: item.Status || null,
      });
    }
  }
  return {
    format: 'subject-agent.container-security-summary.v1',
    imageId: manifest.imageId, os: manifest.os, architecture: manifest.architecture,
    scannedAt: manifest.scannedAt, scanner: manifest.scanner, artifacts: manifest.artifacts,
    osDistribution: { family: report.Metadata.OS.Family, version: report.Metadata.OS.Name, eosl: report.Metadata.OS.EOSL === true },
    countsInformationalOnly: counts, sbomComponents: sbom.components.length,
    highCritical: findings, releaseDecision: 'requires_raw_report_policy_validation',
  };
}

async function privateDirectory(directory, trustedRoot, { chmodDirectory = true } = {}) {
  const absolute = path.resolve(directory);
  const anchor = path.resolve(trustedRoot ?? path.dirname(absolute));
  if (!withinDirectory(anchor, absolute)) throw new Error('unsafe_private_directory');
  const anchorStat = await lstat(anchor);
  if (anchorStat.isSymbolicLink() || !anchorStat.isDirectory()) throw new Error('unsafe_private_directory');
  let current = anchor;
  for (const component of path.relative(anchor, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('unsafe_private_directory');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
  const finalStat = await lstat(absolute);
  if (finalStat.isSymbolicLink() || !finalStat.isDirectory()) throw new Error('unsafe_private_directory');
  if (chmodDirectory) await chmod(absolute, 0o700);
  else if ((finalStat.mode & 0o077) !== 0) throw new Error('unsafe_private_directory');
}

async function privateJson(filename, value) {
  await writeFile(filename, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

async function command(executable, args, { cwd, timeoutMs = 1_000_000 } = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env: scannerEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [], stderr = [];
    let size = 0;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      stream.on('data', data => {
        size += data.length;
        if (size > 32 * 1024 * 1024) child.kill('SIGKILL');
        else chunks.push(data);
      });
    }
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
  });
}

async function runLogged(executable, args, cwd, filename) {
  const result = await command(executable, args, { cwd });
  await privateJson(filename, result);
  if (result.code !== 0 || result.timedOut) throw new Error(`command_failed:${path.basename(filename)}`);
  return result.stdout;
}

export async function scan(options, { root = ROOT, now = () => new Date(), run = runLogged } = {}) {
  const imageId = requireImageId(options.image);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(options.name ?? '')) throw new Error('invalid_scan_name');
  const privateRoot = path.join(root, '.runtime/container-security');
  const trivy = path.resolve(options.trivy ?? path.join(privateRoot, 'bin/trivy'));
  const databaseRepository = options['db-repository'] ?? DB_REPOSITORIES[0];
  if (!DB_REPOSITORIES.includes(databaseRepository)) throw new Error('unsupported_database_repository');
  // Choose once so a scan crossing UTC midnight keeps all summaries together.
  const startedAt = now();
  const summaryDirectory = summaryOutputDirectory(options['summary-output'], { root, now: startedAt });
  const runName = `${options.name}-${startedAt.toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const runDir = path.join(privateRoot, 'runs', runName);
  const outputRoot = path.resolve(options.output ?? path.join(privateRoot, 'evidence'));
  if (withinDirectory(outputRoot, summaryDirectory) || withinDirectory(summaryDirectory, outputRoot)) throw new Error('overlapping_evidence_directories');
  await prepareSummaryDirectory(summaryDirectory, root);
  const evidenceDir = imageEvidenceDirectory(outputRoot, imageId);
  const cacheDir = path.join(privateRoot, 'cache');
  const workDir = path.join(runDir, 'empty-workdir');
  await privateDirectory(workDir, root);
  await privateDirectory(cacheDir, root);
  // The operator-supplied raw evidence root may be outside the source tree,
  // but it must already be a private directory. Never chmod an arbitrary
  // existing host directory supplied as the output path.
  await privateDirectory(outputRoot, path.dirname(outputRoot), { chmodDirectory: false });
  const configFile = path.join(workDir, 'empty-trivy.yaml');
  const ignoreFile = path.join(workDir, 'empty.trivyignore');
  await writeFile(configFile, '{}\n', { flag: 'wx', mode: 0o600 });
  await writeFile(ignoreFile, '', { flag: 'wx', mode: 0o600 });
  let stage = 'inspect';
  try {
    const inspected = JSON.parse(await run('docker', ['image', 'inspect', imageId], workDir, path.join(runDir, 'inspect-command.private.json')));
    const image = inspected[0];
    if (inspected.length !== 1 || image.Id !== imageId || !image.Os || !image.Architecture) throw new Error('invalid_docker_identity');
    const identity = { imageId, os: image.Os, architecture: image.Architecture };
    stage = 'scanner_version';
    const version = await run(trivy, ['--version', '--format', 'json'], workDir, path.join(runDir, 'scanner-version.private.json'));
    const scannerVersion = JSON.parse(version).Version;
    stage = 'database_update';
    await run(trivy, ['image', '--cache-dir', cacheDir, '--config', configFile,
      '--db-repository', databaseRepository, '--download-db-only', '--no-progress'], workDir, path.join(runDir, 'database-update.private.json'));
    const dbBefore = await readFile(path.join(cacheDir, 'db/metadata.json'));
    const database = JSON.parse(dbBefore);
    await writeFile(path.join(runDir, 'database-metadata.json'), dbBefore, { flag: 'wx', mode: 0o600 });
    stage = 'image_scan';
    const reportFile = path.join(runDir, 'vulnerabilities.json');
    await run(trivy, imageScanArgs({ imageId, cacheDir, configFile, ignoreFile, reportFile }), workDir, path.join(runDir, 'scan.private.json'));
    await chmod(reportFile, 0o600);
    const scannedAt = now().toISOString();
    const dbAfter = await readFile(path.join(cacheDir, 'db/metadata.json'));
    if (!dbBefore.equals(dbAfter)) throw new Error('database_changed_during_scan');
    stage = 'sbom_generation';
    const sbomFile = path.join(runDir, 'sbom.cdx.json');
    await run(trivy, ['convert', '--config', configFile, '--format', 'cyclonedx', '--output', sbomFile, reportFile], workDir, path.join(runDir, 'convert.private.json'));
    await chmod(sbomFile, 0o600);
    const reportBytes = await readFile(reportFile), sbomBytes = await readFile(sbomFile);
    const report = JSON.parse(reportBytes), sbom = JSON.parse(sbomBytes);
    stage = 'evidence_validation';
    const manifest = buildManifest({ identity, scannedAt, scannerVersion, databaseUpdatedAt: database.UpdatedAt, report, sbom, reportBytes, sbomBytes });
    const summary = safeSummary(manifest, report, sbom);
    // Never silently replace a previous scan: use a fresh root when refreshing evidence.
    await mkdir(evidenceDir, { mode: 0o700 });
    for (const file of ['vulnerabilities.json', 'sbom.cdx.json']) {
      await copyFile(path.join(runDir, file), path.join(evidenceDir, file));
      await chmod(path.join(evidenceDir, file), 0o600);
    }
    const summaryFile = await writeScanSummary(summaryDirectory, `${runName}.summary.json`, summary, root);
    // The manifest is the completion marker; failures must never leave one behind.
    await privateJson(path.join(evidenceDir, 'manifest.pending.json'), manifest);
    await rename(path.join(evidenceDir, 'manifest.pending.json'), path.join(evidenceDir, 'manifest.json'));
    return { status: 'collected', imageId, manifest: path.relative(root, path.join(evidenceDir, 'manifest.json')), summary: summaryFile };
  } catch (error) {
    const failedAt = now().toISOString();
    await privateJson(path.join(runDir, 'failure.private.json'), { status: 'failed', imageId, stage, failedAt, error: String(error.message) });
    const summaryFile = await writeScanSummary(summaryDirectory, `${runName}.failure.summary.json`, {
      format: 'subject-agent.container-security-summary.v1', status: 'failed', imageId, stage, failedAt,
      releaseDecision: 'incomplete_evidence',
    }, root);
    return { status: 'failed', imageId, stage, privateDirectory: path.relative(root, runDir), summary: summaryFile };
  }
}

export function parseArguments(args) {
  const [action, ...rest] = args;
  if (action !== 'scan') throw new Error('usage: scan --image sha256:64hex --name backend [--trivy /absolute/path/trivy] [--output /private/evidence-root] [--summary-output qa/evidence/container-security-YYYYMMDD] [--db-repository ghcr.io/aquasecurity/trivy-db:2]');
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]?.slice(2);
    if (!['image', 'name', 'trivy', 'output', 'summary-output', 'db-repository'].includes(key) || !rest[index].startsWith('--') || !rest[index + 1] || rest[index + 1].startsWith('--') || options[key]) throw new Error('invalid_arguments');
    options[key] = rest[index + 1];
  }
  requireImageId(options.image);
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await scan(parseArguments(process.argv.slice(2)));
    (result.status === 'collected' ? process.stdout : process.stderr).write(`${JSON.stringify(result)}\n`);
    if (result.status !== 'collected') process.exitCode = 1;
  }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
