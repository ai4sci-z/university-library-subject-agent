---
name: harden-subject-agent-containers
description: Audit and harden this research-agent Docker and software supply chain, including Dockerfiles, Compose isolation, non-root execution, capabilities, writable paths, resource limits, image pinning, dependency provenance, SBOM, vulnerability scanning, CI action pinning, backup safety, and reproducible rollback. Use when changing deployment, dependencies, base images, CI workflows, server configuration, or release gates.
---

# Harden Subject Agent Containers

Read [references/container-release-checklist.md](references/container-release-checklist.md) before changing a production Compose service or base image.

## Workflow

1. Inventory Dockerfiles, Compose services, ports, volumes, networks, build contexts, secrets, health checks, restart policies, backups, and rollback images.
2. Build first; scan source/IaC and the exact resulting images with Trivy or an equivalent scanner. Generate CycloneDX or SPDX SBOMs.
3. Pin base images and CI actions to immutable digests/SHAs where operationally sustainable. Record the update mechanism so security fixes are not frozen forever.
4. Run application containers as non-root where compatible; drop capabilities, enable `no-new-privileges`, set read-only root filesystems and explicit tmpfs/write volumes after testing.
5. Keep database/cache/search/backend on private networks. Expose only the reverse proxy and explicitly local diagnostic ports.
6. Add CPU, memory, PID, log rotation, health, and restart limits proportionate to the 4 vCPU/8 GiB server.
7. Ensure secrets are runtime-only, backups precede migrations, and failed health gates restore application images without deleting volumes/assets.
8. Verify cold deployment, repeat deployment, reboot recovery, migration, six-service health, public smoke tests, and rollback.
9. Persist image digests, source commit, SBOM hash, scanner result, migration/table count, backup ID, and public acceptance evidence.

## Safety rules

- Do not mass-upgrade dependencies or base images merely to silence scanners; verify compatibility and fixed versions.
- Do not enable a read-only filesystem until every required write path is identified.
- Do not expose Docker socket or database/cache ports publicly.
- Do not prune images, volumes, backups, or build caches during an active release unless exact recoverable scope is approved.
- Classify findings by exploitability and reachable surface; unresolved critical/high findings require a documented exception or block release.

## Required gates

- Compose configuration validation, Dockerfile lint, dependency audit, secret scan, image/IaC scan, SBOM generation, health checks, and public Playwright acceptance.
- GitHub Actions must use minimum `permissions`, avoid untrusted event fields inside shell, and pin third-party actions to reviewed commits.
- Final evidence must never include credentials, full environment dumps, prompts, answers, cookies, or raw provider responses.
