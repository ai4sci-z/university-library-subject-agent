import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

const imagePattern = /^sha256:[a-f0-9]{64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const ageLimitMs = 7 * 24 * 60 * 60 * 1000;
const futureToleranceMs = 5 * 60 * 1000;
const severities = ["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"];

export class ContainerSecurityError extends Error {
  constructor(code) {
    super(`Container security evidence rejected: ${code}`);
    this.code = code;
  }
}

function requireEvidence(condition, code) {
  if (!condition) throw new ContainerSecurityError(code);
}

function recentTimestamp(value, now, code) {
  requireEvidence(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value), code);
  const timestamp = Date.parse(value);
  requireEvidence(Number.isFinite(timestamp) && now - timestamp <= ageLimitMs && timestamp - now <= futureToleranceMs, code);
  return timestamp;
}

async function readJson(file, maximumBytes) {
  let descriptor;
  try {
    descriptor = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await descriptor.stat();
    requireEvidence(stat.isFile() && stat.size > 0 && stat.size <= maximumBytes, "invalid_evidence_file");
    const bytes = await descriptor.readFile();
    requireEvidence(bytes.length <= maximumBytes, "invalid_evidence_file");
    return { value: JSON.parse(bytes.toString("utf8")), sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch (error) {
    if (error instanceof ContainerSecurityError) throw error;
    throw new ContainerSecurityError("unreadable_evidence");
  } finally {
    await descriptor?.close();
  }
}

/** Validate private scanner output without printing image environment or raw reports. */
export async function verifyContainerSecurity(directory, expected, now = Date.now()) {
  requireEvidence(expected && imagePattern.test(expected.imageId ?? ""), "invalid_expected_image");
  requireEvidence(expected.os === "linux" && /^[a-z0-9_]+$/.test(expected.architecture ?? ""), "invalid_expected_platform");
  requireEvidence(Number.isFinite(now), "invalid_clock");
  let base;
  try { base = await realpath(directory); } catch { throw new ContainerSecurityError("unreadable_evidence"); }
  const manifest = (await readJson(join(base, "manifest.json"), 64 * 1024)).value;
  requireEvidence(manifest?.format === "subject-agent.container-security.v1", "invalid_manifest");
  requireEvidence(manifest.imageId === expected.imageId, "image_mismatch");
  requireEvidence(manifest.os === expected.os && manifest.architecture === expected.architecture, "platform_mismatch");
  const scannedAt = recentTimestamp(manifest.scannedAt, now, "stale_scan");
  requireEvidence(manifest.scanner?.name === "trivy" && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(manifest.scanner.version ?? ""), "invalid_scanner");
  const databaseUpdatedAt = recentTimestamp(manifest.scanner.databaseUpdatedAt, now, "stale_database");
  requireEvidence(databaseUpdatedAt <= scannedAt + futureToleranceMs, "database_after_scan");

  const reports = {};
  for (const [kind, filename] of [["vulnerabilities", "vulnerabilities.json"], ["sbom", "sbom.cdx.json"]]) {
    const artifact = manifest.artifacts?.[kind];
    requireEvidence(artifact?.file === filename && digestPattern.test(artifact.sha256 ?? ""), "invalid_artifact_reference");
    const report = await readJson(join(base, filename), 150 * 1024 * 1024);
    requireEvidence(report.sha256 === artifact.sha256, "artifact_digest_mismatch");
    reports[kind] = report;
  }

  const report = reports.vulnerabilities.value;
  requireEvidence(report?.SchemaVersion === 2 && report.ArtifactType === "container_image", "invalid_scan_report");
  requireEvidence(report.Metadata?.ImageID === expected.imageId, "scan_image_mismatch");
  requireEvidence(report.Metadata.ImageConfig?.architecture === expected.architecture
    && report.Metadata.ImageConfig?.os === expected.os, "scan_platform_mismatch");
  recentTimestamp(report.CreatedAt, now, "stale_report");
  requireEvidence(Math.abs(Date.parse(report.CreatedAt) - scannedAt) <= 60 * 60 * 1000, "scan_time_mismatch");
  requireEvidence(typeof report.Metadata.OS?.Family === "string" && report.Metadata.OS.Family.length > 0, "missing_os_inventory");
  requireEvidence(report.Metadata.OS.EOSL !== true, "unsupported_os");
  requireEvidence(Array.isArray(report.Results) && report.Results.length > 0, "missing_results");

  const counts = Object.fromEntries(severities.map(severity => [severity, 0]));
  let osPackages = 0;
  let packages = 0;
  for (const result of report.Results) {
    requireEvidence(result && typeof result.Target === "string" && ["os-pkgs", "lang-pkgs"].includes(result.Class), "invalid_result");
    requireEvidence(Array.isArray(result.Packages), "missing_package_inventory");
    packages += result.Packages.length;
    if (result.Class === "os-pkgs") osPackages += result.Packages.length;
    requireEvidence(result.Vulnerabilities === undefined || Array.isArray(result.Vulnerabilities), "invalid_vulnerabilities");
    requireEvidence(result.ModifiedFindings === undefined || (Array.isArray(result.ModifiedFindings) && result.ModifiedFindings.length === 0), "filtered_findings");
    for (const vulnerability of result.Vulnerabilities ?? []) {
      requireEvidence(vulnerability && typeof vulnerability.VulnerabilityID === "string"
        && vulnerability.VulnerabilityID.length > 0 && typeof vulnerability.PkgName === "string"
        && vulnerability.PkgName.length > 0 && severities.includes(vulnerability.Severity), "invalid_vulnerability");
      counts[vulnerability.Severity] += 1;
    }
  }
  requireEvidence(osPackages > 0, "missing_os_inventory");

  const sbom = reports.sbom.value;
  requireEvidence(sbom?.bomFormat === "CycloneDX" && ["1.4", "1.5", "1.6", "1.7"].includes(sbom.specVersion), "invalid_sbom");
  requireEvidence(Array.isArray(sbom.components) && sbom.components.length > 0, "missing_sbom_components");
  requireEvidence(sbom.metadata?.component?.type === "container", "missing_sbom_container");
  const properties = sbom.metadata.component.properties;
  const imageBindings = Array.isArray(properties)
    ? properties.filter(property => property?.name === "aquasecurity:trivy:ImageID") : [];
  requireEvidence(imageBindings.length === 1 && imageBindings[0].value === expected.imageId, "sbom_image_mismatch");
  requireEvidence(counts.UNKNOWN === 0, "unknown_vulnerability_severity");
  requireEvidence(counts.HIGH === 0 && counts.CRITICAL === 0, "high_or_critical_vulnerabilities");

  return { format: "subject-agent.container-security-verification.v1", passed: true,
    imageId: expected.imageId, os: expected.os, architecture: expected.architecture,
    scannedAt: manifest.scannedAt, databaseUpdatedAt: manifest.scanner.databaseUpdatedAt,
    scannerVersion: manifest.scanner.version, packageCount: packages, osPackageCount: osPackages,
    sbomComponentCount: sbom.components.length, vulnerabilities: counts,
    artifacts: { vulnerabilities: reports.vulnerabilities.sha256, sbom: reports.sbom.sha256 } };
}
