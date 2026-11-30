import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const { verifyContainerSecurity } = await import(path.join(root, "deploy/lib/container-security-policy.mjs"));
const { verifyDeploymentSecurity, requiredServices } = await import(path.join(root, "scripts/verify-deployment-security.mjs"));
const { resolveComposeImages } = await import(path.join(root, "deploy/lib/resolve-compose-images.mjs"));
const imageId = `sha256:${"a".repeat(64)}`;
const expected = { imageId, os: "linux", architecture: "arm64" };
const now = Date.parse("2026-09-19T06:00:00.000Z");
const scannedAt = new Date(now - 60_000).toISOString();
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "container-security-test-"));
  const report = { SchemaVersion: 2, ArtifactType: "container_image", CreatedAt: scannedAt,
    Metadata: { ImageID: imageId, ImageConfig: { architecture: "arm64", os: "linux" }, OS: { Family: "alpine", Name: "3.22" } },
    Results: [{ Target: "alpine", Class: "os-pkgs", Packages: [{ Name: "musl", Version: "1.2.5" }], Vulnerabilities: [] as any[] }] };
  const sbom = { bomFormat: "CycloneDX", specVersion: "1.7", metadata: { component: { type: "container",
    properties: [{ name: "aquasecurity:trivy:ImageID", value: imageId }] } }, components: [{ type: "library", name: "musl", version: "1.2.5" }] };
  const manifest = { format: "subject-agent.container-security.v1", ...expected, scannedAt,
    scanner: { name: "trivy", version: "0.68.0", databaseUpdatedAt: scannedAt },
    artifacts: { vulnerabilities: { file: "vulnerabilities.json", sha256: "" }, sbom: { file: "sbom.cdx.json", sha256: "" } } };
  async function save() {
    const reportText = JSON.stringify(report);
    const sbomText = JSON.stringify(sbom);
    manifest.artifacts.vulnerabilities.sha256 = digest(reportText);
    manifest.artifacts.sbom.sha256 = digest(sbomText);
    await writeFile(path.join(directory, "vulnerabilities.json"), reportText);
    await writeFile(path.join(directory, "sbom.cdx.json"), sbomText);
    await writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest));
  }
  await save();
  return { directory, report, sbom, manifest, save };
}

test("container security verifies actual image, raw inventory, SBOM and low findings", async t => {
  const f = await fixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  f.report.Results[0].Vulnerabilities.push({ VulnerabilityID: "CVE-fixture", PkgName: "musl", Severity: "LOW" });
  await f.save();
  const result = await verifyContainerSecurity(f.directory, expected, now);
  assert.equal(result.passed, true);
  assert.equal(result.osPackageCount, 1);
  assert.equal(result.vulnerabilities.LOW, 1);
  assert.equal(result.imageId, imageId);
});

test("container security rejects stale, filtered, empty, tampered or mismatched evidence", async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof fixture>>) => void, string][] = [
    ["manifest image", f => { f.manifest.imageId = `sha256:${"b".repeat(64)}`; }, "image_mismatch"],
    ["raw image", f => { f.report.Metadata.ImageID = `sha256:${"b".repeat(64)}`; }, "scan_image_mismatch"],
    ["raw platform", f => { f.report.Metadata.ImageConfig.architecture = "amd64"; }, "scan_platform_mismatch"],
    ["sbom image", f => { f.sbom.metadata.component.properties[0].value = `sha256:${"b".repeat(64)}`; }, "sbom_image_mismatch"],
    ["ambiguous sbom", f => { f.sbom.metadata.component.properties.push({ name: "aquasecurity:trivy:ImageID", value: `sha256:${"b".repeat(64)}` }); }, "sbom_image_mismatch"],
    ["expired scan", f => { f.manifest.scannedAt = "2026-09-01T00:00:00.000Z"; }, "stale_scan"],
    ["expired db", f => { f.manifest.scanner.databaseUpdatedAt = "2026-09-01T00:00:00.000Z"; }, "stale_database"],
    ["future scan", f => { f.manifest.scannedAt = "2026-10-01T00:00:00.000Z"; }, "stale_scan"],
    ["raw expired", f => { f.report.CreatedAt = "2026-09-01T00:00:00.000Z"; }, "stale_report"],
    ["empty inventory", f => { f.report.Results[0].Packages = []; }, "missing_os_inventory"],
    ["empty sbom", f => { f.sbom.components = []; }, "missing_sbom_components"],
    ["unsupported sbom", f => { f.sbom.specVersion = "9.0"; }, "invalid_sbom"],
    ["path traversal", f => { f.manifest.artifacts.sbom.file = "../sbom.cdx.json"; }, "invalid_artifact_reference"],
    ["filtered findings", f => { (f.report.Results[0] as any).ModifiedFindings = [{}]; }, "filtered_findings"],
    ["invalid severity", f => { f.report.Results[0].Vulnerabilities.push({ VulnerabilityID: "CVE-test", PkgName: "musl", Severity: "none" }); }, "invalid_vulnerability"],
    ["unknown severity", f => { f.report.Results[0].Vulnerabilities.push({ VulnerabilityID: "CVE-test", PkgName: "musl", Severity: "UNKNOWN" }); }, "unknown_vulnerability_severity"],
    ["unfixed high", f => { f.report.Results[0].Vulnerabilities.push({ VulnerabilityID: "CVE-test", PkgName: "musl", Severity: "HIGH" }); }, "high_or_critical_vulnerabilities"],
    ["critical", f => { f.report.Results[0].Vulnerabilities.push({ VulnerabilityID: "CVE-test", PkgName: "musl", Severity: "CRITICAL", FixedVersion: "1.2.6" }); }, "high_or_critical_vulnerabilities"],
    ["unsupported OS", f => { (f.report.Metadata.OS as any).EOSL = true; }, "unsupported_os"]
  ];
  for (const [name, mutate, code] of cases) await t.test(name, async t => {
    const f = await fixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
    mutate(f); await f.save();
    await assert.rejects(verifyContainerSecurity(f.directory, expected, now), (error: any) => error.code === code);
  });
});

test("container security file read rejects substituted bytes and symbolic links", async t => {
  const f = await fixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  await writeFile(path.join(f.directory, "vulnerabilities.json"), "{}");
  await assert.rejects(verifyContainerSecurity(f.directory, expected, now), (error: any) => error.code === "artifact_digest_mismatch");
  await f.save();
  await rm(path.join(f.directory, "sbom.cdx.json"));
  await symlink("vulnerabilities.json", path.join(f.directory, "sbom.cdx.json"));
  await assert.rejects(verifyContainerSecurity(f.directory, expected, now), (error: any) => error.code === "unreadable_evidence");
});

test("container security CLI fails closed without disclosing malformed report content", async t => {
  const f = await fixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  await writeFile(path.join(f.directory, "manifest.json"), "private-fixture-content");
  const result = spawnSync(process.execPath, [path.join(root, "scripts/verify-container-security.mjs"),
    "--evidence", f.directory, "--image-id", imageId, "--os", "linux", "--architecture", "arm64"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).code, "unreadable_evidence");
  assert.ok(!result.stderr.includes("private-fixture-content"));
  assert.equal(await readFile(path.join(f.directory, "manifest.json"), "utf8"), "private-fixture-content");
});

test("deployment security covers every service and verifies shared image only once", async t => {
  const f = await fixture();
  const parent = await mkdtemp(path.join(tmpdir(), "deployment-security-test-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await rename(f.directory, path.join(parent, imageId.slice(7)));
  const lines = requiredServices.map((service: string) => `${service} ${imageId} linux arm64`);
  const result = await verifyDeploymentSecurity(lines.join("\n"), parent, now);
  assert.equal(Object.keys(result.services).length, 17);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].imageId, imageId);
  await assert.rejects(verifyDeploymentSecurity(lines.slice(1).join("\n"), parent, now), (error: any) => error.code === "incomplete_service_inventory");
  await assert.rejects(verifyDeploymentSecurity([...lines, lines[0]].join("\n"), parent, now), (error: any) => error.code === "invalid_inventory");
  const different = lines.map((line: string, index: number) => index === 0 ? line.replace(imageId, `sha256:${"b".repeat(64)}`) : line);
  await assert.rejects(verifyDeploymentSecurity(different.join("\n"), parent, now), (error: any) => error.code === "unreadable_evidence");
  const mixed = lines.map((line: string, index: number) => index === 0 ? line.replace("arm64", "amd64") : line);
  await assert.rejects(verifyDeploymentSecurity(mixed.join("\n"), parent, now), (error: any) => error.code === "platform_mismatch");
});

test("deployment shell gate rejects missing evidence before Docker or service mutation", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "deployment-security-shell-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = spawnSync("bash", [path.join(root, "deploy/verify-container-security.sh"),
    "--evidence-root", path.join(directory, "absent")], {
      encoding: "utf8",
      env: { ...process.env, CONTAINER_SECURITY_EXPECTED_ARCHITECTURE: "arm64" }
    });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /evidence directory is missing/);
  const help = spawnSync("bash", [path.join(root, "deploy/verify-container-security.sh"), "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /candidate\|running/);
});

test("deployment shell derives immutable IDs in both modes and never starts application services", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "deployment-security-adapter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const evidence = path.join(directory, "evidence");
  await mkdir(bin); await mkdir(evidence);
  const callFile = path.join(directory, "calls");
  const inputFile = path.join(directory, "inventory");
  const configFile = path.join(directory, "compose.json");
  await writeFile(path.join(evidence, "release-manifest.json"), "{}\n");
  await writeFile(path.join(evidence, "release-images.json"), "{}\n");
  await writeFile(configFile, JSON.stringify({ services: Object.fromEntries(requiredServices.map((service: string) =>
    [service, { image: `fixture-${service}:test`, environment: { PRIVATE_VALUE: "not-for-output" } }])) }));
  const fakeDocker = `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GATE_CALL_FILE"
case "$1" in
  compose)
    case " $* " in
      *' config --format json '*) /bin/cat "$GATE_CONFIG_FILE" ;;
      *' ps -q '*) printf '%s\\n' '${"c".repeat(64)}' ;;
      *) exit 97 ;;
    esac ;;
  image)
    case " $* " in
      *'{{.Id}}'*) printf '%s\\n' '${imageId}' ;;
      *'{{.Os}} {{.Architecture}}'*) printf 'linux arm64\\n' ;;
      *) exit 98 ;;
    esac ;;
  inspect) printf '%s\\n' '${imageId}' ;;
  run)
    case " $* " in
      *' /gate/resolve.mjs '*) "$GATE_NODE" "$GATE_RESOLVER" ;;
      *' /gate/scripts/verify-deployment-security.mjs '*) /bin/cat > "$GATE_INPUT_FILE"; exit "${"${GATE_RESULT:-0}"}" ;;
      *) /bin/cat >/dev/null ;;
    esac ;;
  *) exit 99 ;;
esac
`;
  const binary = path.join(bin, "docker");
  await writeFile(binary, fakeDocker); await chmod(binary, 0o700);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GATE_CALL_FILE: callFile, GATE_INPUT_FILE: inputFile,
    GATE_CONFIG_FILE: configFile, GATE_NODE: process.execPath, GATE_RESOLVER: path.join(root, "deploy/lib/resolve-compose-images.mjs"),
    CONTAINER_SECURITY_EXPECTED_ARCHITECTURE: "arm64" };
  for (const mode of ["candidate", "running"]) {
    await writeFile(callFile, "");
    const result = spawnSync("bash", [path.join(root, "deploy/verify-container-security.sh"), "--mode", mode,
      "--evidence-root", evidence], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    const inventory = await readFile(inputFile, "utf8");
    assert.equal(inventory.trim().split("\n").length, 17);
    assert.ok(!inventory.includes("not-for-output"));
    const calls = await readFile(callFile, "utf8");
    assert.match(calls, /--network none --read-only --cap-drop ALL --security-opt no-new-privileges/);
    assert.match(calls, /--entrypoint node sha256:[a-f0-9]{64} \/gate\/scripts\/verify-deployment-security.mjs/);
    assert.doesNotMatch(calls, /docker\.sock| compose .* (?:up|start|stop|pull|build) /);
    assert.equal((calls.match(/ ps -q /g) ?? []).length, mode === "running" ? 14 : 0);
  }
  const rejected = spawnSync("bash", [path.join(root, "deploy/verify-container-security.sh"), "--evidence-root", evidence], {
    encoding: "utf8", env: { ...env, GATE_RESULT: "1" } });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /one or more image reports/);
});

test("real offline Compose includes dependencies; structured service resolution remains exact", () => {
  const services: Record<string, any> = Object.fromEntries(requiredServices.map((service: string) => [service, { image: `fixture-${service}:test` }]));
  services.backend.depends_on = ["mysql", "redis"];
  services.migrate.depends_on = ["mysql"];
  const args = ["compose", "--project-directory", tmpdir(), "--project-name", "security-parser-test", "-f", "-"];
  const options = { input: JSON.stringify({ services }), encoding: "utf8" as const,
    env: { PATH: process.env.PATH, HOME: process.env.HOME } };
  const listed = spawnSync("docker", [...args, "config", "--images", "backend"], options);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.trim().split("\n").length > 1, "real Compose includes mysql and redis dependencies");
  const parsed = spawnSync("docker", [...args, "config", "--format", "json"], options);
  assert.equal(parsed.status, 0, parsed.stderr);
  const resolved = resolveComposeImages(JSON.parse(parsed.stdout));
  const rows = resolved.trim().split("\n");
  assert.equal(rows.length, 17);
  assert.equal(rows.filter((row: string) => row.startsWith("backend ")).join(""), "backend fixture-backend:test");
  assert.equal(rows.filter((row: string) => row.startsWith("migrate ")).join(""), "migrate fixture-migrate:test");
  delete services.ops.image;
  assert.throws(() => resolveComposeImages({ services }), /explicit_service_image_required/);
});

test("release checks candidate images before service mutation and rechecks running images", async () => {
  const deploy = await readFile(path.join(root, "deploy/一键部署.sh"), "utf8");
  const marker = "# ── 3. 构建与启动";
  const stage = deploy.slice(deploy.indexOf(marker));
  const gate = stage.indexOf("bash deploy/verify-container-security.sh --mode candidate");
  assert.ok(gate > 0);
  assert.ok(stage.indexOf("compose --profile tools build migrate ops") < gate);
  assert.ok(stage.indexOf("compose up -d mysql redis") > gate);
  assert.ok(stage.indexOf("compose run --rm migrate") > gate);
  assert.match(stage.slice(gate, stage.indexOf("RESEARCH_EVAL_MIGRATION_HEAD=", gate)), /ROLLBACK_ARMED=0/);
  const prepare = deploy.slice(deploy.indexOf("prepare_rollback_images()"), deploy.indexOf("rollback_startup_failed()"));
  assert.doesNotMatch(prepare, /ROLLBACK_ARMED=1/);
  assert.match(stage, /ROLLBACK_ARMED=1\ncompose up -d mysql redis/);
  const verify = await readFile(path.join(root, "deploy/verify-release.sh"), "utf8");
  assert.match(verify, /bash deploy\/verify-container-security\.sh --mode running/);
  assert.equal(stage.match(/compose --profile tools build migrate ops >\/dev\/null/g)?.length, 1);
});

test("preparation failures leave existing services untouched before rollback is armed", async () => {
  const deploy = await readFile(path.join(root, "deploy/一键部署.sh"), "utf8");
  const onExit = deploy.slice(deploy.indexOf("on_exit() {"), deploy.indexOf("\ntrap on_exit EXIT"));
  const prepare = deploy.slice(deploy.indexOf("\nprepare_rollback_images\n") + 1, deploy.indexOf("\nROLLBACK_ARMED=1\ncompose up -d mysql redis"));
  assert.ok(prepare.startsWith("prepare_rollback_images\n"));
  for (const step of ["build", "pull", "gate", "protocol"]) {
    const script = `set -euo pipefail
ROLLBACK_ARMED=0
ROLLBACK_SEARXNG_SETTINGS=""
ROLLBACK_STATE_DIR="/unused-fixture-state"
DEPLOY_SOURCE_COMMIT="${"a".repeat(40)}"
BACKEND_IMAGE="fixture-backend"
prepare_rollback_images() { :; }
restore_rollback_images() { printf 'ROLLBACK_CALLED\\n'; }
compose() { case "$*" in *build*) [ "$FAIL_STEP" != build ] ;; *pull*) [ "$FAIL_STEP" != pull ] ;; *) printf 'UNEXPECTED_SERVICE_MUTATION\\n'; return 99 ;; esac; }
bash() { case "$1" in deploy/verify-container-security.sh) [ "$FAIL_STEP" != gate ] ;; *) : ;; esac; }
select_searxng_image() { :; }
docker() { printf '%s\\n' '${imageId}'; }
publication_protocol_for_image() { if [ "$FAIL_STEP" = protocol ]; then printf 'UNKNOWN'; else printf 'V1'; fi; }
die() { exit 42; }
ok() { :; }
${onExit}
trap on_exit EXIT
${prepare}
exit 43
`;
    const result = spawnSync("bash", ["-c", script], { cwd: root, encoding: "utf8", env: { ...process.env, FAIL_STEP: step } });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /ROLLBACK_CALLED|UNEXPECTED_SERVICE_MUTATION/);
  }
});
