---
name: handoff-subject-agent-production
description: Take over, deploy, verify, and document the university library subject-agent production project with the shortest safe path. Use when rebuilding a lost local database, finding already-provided server secrets without exposing them, SSHing to the public ECS, syncing source, running one production deployment, verifying public health/Playwright evidence, recording handoff results, or extending the deployment playbook after hard production incidents.
---

# Handoff Subject Agent Production

Use this as the top-level handoff runbook. Also use the narrower skills when relevant: `prevent-subject-agent-secret-leaks` for credentials, `operate-deepseek-production` for model/provider release checks, and `harden-subject-agent-containers` for Compose/image changes.

## Shortest Safe Path

1. Freeze intent and commit state.
   - Run `git status --short --branch`.
   - Identify whether the goal is source-only sync, app deployment, database recovery, or full takeover.
   - Do not claim takeover until a public deployment and independent verification both pass.

2. Rebuild local database only from source.
   - Start the project MySQL with the repo script.
   - If a fresh rebuild was partially migrated with the low-privilege app user, remove only the newly-created local dev volume, then rerun migrations with `MIGRATION_DATABASE_URL` as root and seed with the runtime user.
   - Verify migration count, total table count, app table count, and core seed counts before touching production.

3. Find production secrets by location, not by value.
   - Treat server-owned `deploy/.env.production` or a managed secret store as the source of authority.
   - Confirm keys/base URLs with presence, length, hostname, or irreversible fingerprint only.
   - Never print API keys, database URLs, JWT secrets, cookies, prompt/answer text, provider error bodies, or full env dumps.

4. Make the smallest source-controlled fix needed for the release.
   - Prefer fixing reproducibility, release verification, or the urgent product bug in source.
   - Run the narrow test first, then `npm run check`.
   - If Docker access is blocked by sandbox, rerun the same command with approval rather than weakening the gate.

5. Sync source to the public server without secrets.
   - Materialize the final 40-character commit with `git archive` into a temporary release directory, then use `rsync -a --delete` or the project-approved sync mechanism.
   - Exclude `.git`, `.env*`, `node_modules`, `dist`, `preview`, `.runtime`, release state, backups, and test reports.
   - Preserve server `deploy/.env.production` permissions and contents.

6. Deploy with an explicit final commit.
   - Pass `DEPLOY_SOURCE_COMMIT=<40-hex-commit>` to `deploy/一键部署.sh`.
   - Build all candidate roles, then collect exact-image evidence with `deploy/collect-container-security.sh`; point `CONTAINER_SECURITY_EVIDENCE_DIR` at that private root. The candidate gate rejects missing, stale or blocked scans before changing services. See `docs/03-开发与架构/容器安全扫描说明.md` for the collector prerequisites and refresh procedure.
   - Let the script build, back up, migrate, recreate containers, run production gates, and retain rollback images.
   - Do not edit production-only code to pass a release.

7. Verify independently after the deployment script exits.
   - Run `DEPLOY_SOURCE_COMMIT=<same-commit> bash deploy/verify-release.sh` on the server.
   - Check `http://<public-host>/api-health/ready`.
   - Run the no-secret public Playwright subset first. Run privileged/admin or write/AI canary tests only with protected credentials and explicit canary intent.
   - Scan production logs with counts only for sensitive/error patterns.
   - For SW-11 releases, run `npm run verify:sw11-candidate -- --release` before transfer. Public checks stay read-only; the source-withdrawal scenario runs only against an isolated acceptance database/application stack, never the production database. Follow `docs/03-开发与架构/SW-11候选部署与复验.md`.

8. Record evidence without secrets.
   - Record commit, public URL, migration/table counts, service count/health, rollback marker, model selector result, Playwright result, health response category, and sensitive-log match counts.
   - Write the controlled secret handoff package or migration script as a future task unless the user explicitly asks to implement it now.

## Faster Repeat Path

Use this when the previous release path already worked and the change is small:

1. Run the narrow affected test and `npm run verify:secrets`.
2. Run `npm run check` unless the change is docs-only and no executable/deploy code changed.
3. Commit locally.
4. `rsync` source with the standard excludes.
5. Deploy with `DEPLOY_SOURCE_COMMIT`.
6. Run independent `verify-release.sh`, public ready, and no-secret Playwright subset.
7. Record only new evidence that changed.

Do not redeploy production solely to align a self-referential documentation hash or timestamp. Prefer stable wording such as "current Git commit is bound in release-state" and take live evidence separately.

### Keep Repeat Releases Cache-Friendly

- Build the transfer directory from `git archive <40-hex-commit>` instead of the working tree. This excludes untracked local data by construction and makes the synced bytes match the release identity.
- Keep a pure frontend batch limited to frontend source, frontend tests, and documentation. Do not casually touch the root lockfile, `backend/package.json`, backend source, or deploy files; those changes invalidate the backend and large Word/image runtime layers.
- Still use the normal one-command deployment for a pure frontend batch. With unchanged backend/deploy dependency boundaries, the server cache makes backend, Word, and image builds fast while preserving the single release identity and rollback contract.
- Do not prune the server build cache before a normal release. If a large runtime unexpectedly rebuilds, diagnose the changed Docker inputs before inventing a hot patch.
- Use a frontend-only container replacement only through a source-controlled release helper that records separate frontend commit evidence and preserves rollback. An ad hoc replacement must not overwrite the global backend release identity or be reported as a full-stack release.

## Common Problems

Read [references/deployment-problems.md](references/deployment-problems.md) when a gate fails, production verification disagrees with the deploy script, Docker/registry/network behaves oddly, local database rebuild fails, or a new deployment incident should be added to the playbook.

## Updating This Skill

After any hard deployment issue, append the minimum reusable lesson to `references/deployment-problems.md`:

- symptom
- fastest diagnosis
- safe fix
- verification command
- what not to do

Keep secrets, raw logs, full prompts/answers, cookies, and provider response bodies out of the skill.
