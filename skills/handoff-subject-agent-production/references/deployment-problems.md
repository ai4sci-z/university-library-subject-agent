# Deployment Problems Playbook

Use this file for concrete deployment failures that are likely to recur. Keep entries short and actionable.

## Local Database Rebuild

### Half migration after running with the app user

- Symptom: `db:migrate` starts from an empty local database but fails because the runtime account lacks DDL privileges, leaving a partially-created dev schema.
- Fast diagnosis: Check that this is a new local dev/test volume, not production; compare migration ledger/table count against source.
- Safe fix: Remove only the newly-created local dev volume, restart MySQL, run migrations with `MIGRATION_DATABASE_URL` as root, then seed with `DATABASE_URL` as the runtime account.
- Verify: Count Drizzle migrations, total tables, app tables, and core seeded records.
- Do not: Grant broad DDL to the runtime account or delete any production volume.

### Optional local env file stops post-migration preview recovery

- Symptom: An incremental local migration and data checks pass, then an auxiliary audit/restart script fails with ENOENT for `backend/.env`.
- Fast diagnosis: Check file presence, applied migration head/hash and the last successful integrity step. This project can use local development defaults without an env file; missing optional configuration does not mean the database was lost.
- Safe fix: Guard the optional read and use the existing verified loopback defaults. Resume only the unfinished audit/start steps after checking the new schema; do not repeat a migration or reseed. Verify owned PID, command and cwd before stopping a running preview. Keep model credentials excluded from local deterministic processes.
- Verify: Preview and database health, read-only `demo:audit-local`, preserved original row counts/checksums and configuration fingerprints; backups remain private under `.runtime/backups/`.
- Do not: Create replacement credentials just to satisfy a file read, reset daily data, or treat a later script error as evidence that earlier DDL rolled back.

## Secret Handoff

### User asks where the keys are

- Symptom: The repo has no usable production keys, but the server deploy works.
- Fast diagnosis: Confirm server `deploy/.env.production` exists, has restricted permissions, and contains required variables as booleans/lengths/hostnames only.
- Safe fix: Use server-owned env for current deployment. Document a future controlled secret handoff package or secret-manager migration before changing servers.
- Verify: Container env presence, model selector mapping, public ready model status, and a real provider probe where allowed.
- Do not: Print keys, copy env contents to docs/chat/Git, or pass passwords on command lines.

## Source Sync

### Server has no Git checkout

- Symptom: Remote deploy directory lacks `.git`; `git pull` is not possible.
- Fast diagnosis: Check deploy directory and existing release-state; confirm server-owned env is present.
- Safe fix: Materialize the final 40-character commit with `git archive` into a temporary directory, then run `rsync -a --delete` with standard excludes: `.git`, `.env*`, dependency directories, build outputs, previews, runtime state, release-state, backups, import data, and reports.
- Verify: Confirm the archive commit matches `DEPLOY_SOURCE_COMMIT`, spot-check changed source files on remote, and confirm `deploy/.env.production` remains mode `0600`.
- Do not: Archive or sync local env files, test reports, browser traces, or generated builds as source of truth.

## Deployment Verification

### New self foreign key cannot use a unique index added in the same ALTER

- Symptom: MySQL reports `ER_CANNOT_ADD_FOREIGN` / errno 1215, `Cannot add foreign key constraint`, while a migration adds columns, a unique index and a self foreign key together; the source definition alone appears complete.
- Fast diagnosis: Inspect the actual unique index and foreign-key metadata on a private migrated database. Do not assume that an index declared earlier in the same ALTER is already available to the foreign-key validator.
- Safe fix: For this failure, first add the columns, CHECK and referenced unique index, then add the self FK in a second ALTER. Add a source-controlled release/rollback guard for every partial state and for complete DDL without its migration-ledger entry. The two statements are not one atomic migration.
- Verify: Run `research-agent-replan-operation-migration.integration.test.ts` against the handed-over isolated 3307 fixture, covering clean install, upgrade, preserved rows, reference enforcement, partial/drift rejection and the old release gate. The 0058 contract requires 59 ledger entries and the exact 12-part structure probe.
- Do not: Drop the FK to make migration pass, disable FK checks for business writes, blindly rerun after partial DDL, synthesize a completed ledger entry, or restart writers while schema integrity remains unverified.

### No schema migration, but upload publication is not backward compatible

- Symptom: A new API records `checkpoint.publication.pending`, while a legacy ingestion worker can claim it before the file is published; an image-only rollback may reintroduce that worker.
- Fast diagnosis: Check the trusted publication probe result for the exact image and the stopped-system aggregate of legacy/pending/ready/invalid rows. A worker entrypoint file and an unchanged migration count do not prove protocol support.
- Safe fix: Use the source-controlled release script: stop and verify frontend, API, then ingestion worker; create internal replacement containers without starting them, check their actual Image IDs/stopped states/declared launcher and allow mounts only under the production object and temporary directories, then start and verify bundle hashes before opening frontend. A post-start-only check is too late for a misconfigured legacy consumer. Mounted npm metadata or a system entrypoint can redirect execution while dist hashes remain unchanged; protecting `/app` alone is insufficient. Rollback first stops all writers, waits for in-flight database transactions with a bounded read lock, then applies both protocol and existing schema/product-batch gates and the same staged startup.
- Verify locally: Build the backend, run `node scripts/verify-upload-publication-release-local.mjs --run`, the deployment fault tests and `npm run check`. The container harness uses cached images, no network and private fixtures; it proves the helper/container/database boundary, not a full fourteen-service deployment. After an authorized actual deployment, also run independent `verify-release.sh`.
- Do not: Invoke an unfamiliar worker with a new CLI flag to probe compatibility, infer V1 from file presence, clear publication markers, delete shared objects, or launch a legacy image with any V1 records. Unknown/unreadable state keeps the application stopped and preserves data for forward repair or paired-backup recovery.
- Trust boundary: The hash-bound manifest verifies build consistency, not third-party signing or arbitrary malicious code. Older Q43 images without a manifest are conservatively classified as LEGACY; see `docs/03-开发与架构/上传发布协议升级与回滚.md` for recovery choices.

### Word generator upgrade leaves old jobs unable to finish

- Symptom: A v1 queued/recovered export is processed by the v2 generator, then rejected at publication because its immutable job provenance still declares v1. Retrying that job cannot change its input contract.
- Fast diagnosis: Compare the job's generator/preset/schema/equation versions with the running API and Word worker constants. Check lease expiry and attempt count; unchanged SQL migration numbers do not establish generator compatibility.
- Safe fix: Stop the old Word worker before the coordinated fixed-commit release. The v2 claim path marks incompatible queued/expired exports `word_toolchain_changed`, preserves their provenance, and lets the user create a fresh export with the current generator. Active leases are not seized. Keep old ready files and strict manifest validation. Expired final attempts become explicit failures; current-version jobs retain the normal retry path.
- Verify locally: Run `research-word-upgrade.integration.test.ts` in the isolated backend gate, then the real renderer/browser acceptance under `backend/tests/acceptance/README.sw25-word.md`. Confirm the old job's prompt, new v2 job, exact-version download and all three gates. A DOCX ZIP or a mocked renderer alone is insufficient.
- Missing local fonts: Use the existing runtime plus a private fontconfig/cache pointing to a verified official Noto CJK release and its license. Keep source/version/hash evidence; do not install fonts globally, replace `fc-match` with a stub, or bypass the render gate. Production's font package still needs verification in its actual image.
- Do not: Rewrite old `inputHash`/generator fields, relabel an old artifact as v2, mix API/worker commits, or resume a legacy worker over newer queued jobs during rollback. The ingestion publication probe covers ingestion, not Word generator compatibility; inspect Word queues separately before a backward release and retain a stopped worker when compatibility is unproven.

### Migration count and compound-index checks drift after a new migration

- Symptom: A local migration succeeds but release checks expect the previous count, or report five expected artifacts as six.
- Fast diagnosis: Compare SQL file count and journal entry count. Migration numbering starts at 0000, so migration 0052 means 53 applied entries. MySQL `information_schema.statistics` returns one row per indexed column, not per index.
- Safe fix: Update the current release and migration-test baselines together. For a compound unique index, verify uniqueness, exact column count and ordered column names, then count it as one artifact. Do not rewrite dated historical deployment evidence.
- Verify: Run fresh-database and previous-version migration tests, the deployment rollback test, and `npm run check`. Test an empty/malformed/failed metadata query as well as partially applied DDL; these must block both release and automatic recovery of the old image.
- Do not: Convert a failed schema probe into zero artifacts, or infer that the database is unchanged solely because the migration ledger did not advance.

### Valid MySQL CHECK reports an incomplete migration

- Symptom: Migration 0057 succeeds but the release probe returns 5/6. `CHECK_CLAUSE` may contain backslash-escaped quotes around charset-prefixed string literals, even when the DDL is correct.
- Fast diagnosis: Run the exact extracted deployment probe on both a fresh and upgraded isolated database, using the intended runtime account. Compare its CHECK metadata with the expected full expression; shell-only mocks do not validate MySQL metadata formatting.
- Safe fix: Normalize the specific escaped quote representation with `REPLACE(cc.check_clause,0x5c27,0x27)` before the existing charset/identifier replacements and exact binary comparison. Hex literals work with both default SQL mode and `NO_BACKSLASH_ESCAPES`. Keep CHECK enforcement, exact scope enum/default and target nullability checks.
- Verify: `research-agent-replan-scope-migration.integration.test.ts` and `research-replan-scope-deploy.test.ts`, then `npm run check`. Both SQL modes must return 0 for the legacy schema and 6 for the complete schema, reject partial/disabled/tautological/inverted/wrong-table constraints and column drift, and preserve historical rows. A temporary DML-only account must see the CHECK without gaining DDL privileges.
- Do not: Accept 5 as success, lowercase arbitrary literals, ignore the CHECK expression, or grant broad privileges to the application account.

### `一键部署.sh` passes but standalone `verify-release.sh` fails identity binding

- Symptom: Built-in deployment verification reports success; a later manual `DEPLOY_SOURCE_COMMIT=... bash deploy/verify-release.sh` fails at backend/eval-worker three-part identity.
- Fast diagnosis: Inspect whether `verify-release.sh` incorrectly depends on process-local `RESEARCH_EVAL_*` variables exported by the deploy script.
- Safe fix: In standalone verification, derive expected migration head from source and expected runtime image from the actual backend container when process env is absent; still compare backend and eval-worker container env against source commit, migration head, declared image, and actual Image ID.
- Verify: Add/adjust a deploy safety unit test, run the narrow test, `npm run check`, redeploy, then rerun standalone `verify-release.sh`.
- Do not: Remove runtime identity checks or accept only "variable exists" as proof.

## Docker And Registry

### Per-service image lookup unexpectedly returns dependencies

- Symptom: `compose config --images backend` returns several lines, so the candidate security gate rejects a valid Compose file.
- Fast diagnosis: Reproduce with a small offline Compose file containing `depends_on`; this command includes dependency images.
- Safe fix: Read `compose config --format json` and select each exact `.services[service].image`. Keep all 17 required roles, including backup/migrate/ops; declare explicit tool image names. Parse full configuration only through stdin because it may contain secret values.
- Verify: Run `backend/tests/container-security-policy.test.ts`; then use `deploy/verify-container-security.sh --inventory-only` on prepared candidates. Inspect only service names, immutable IDs and platforms.
- Prerequisite: `CONTAINER_SECURITY_NODE_IMAGE` (default `node:24-alpine`) must resolve through local `docker image inspect`; a BuildKit-only layer cache is not sufficient. Prepare the trusted parser image before collection; the gate does not silently pull it.
- Do not: Select the first/last image, print full Compose JSON, or count duplicate shared images as distinct scans.

### Build preparation failure interrupts the existing site

- Symptom: A failed build, pull or protocol check triggers the EXIT rollback path before any new service has started.
- Fast diagnosis: Check whether `prepare_rollback_images` sets `ROLLBACK_ARMED=1` too early.
- Safe fix: Snapshot rollback images while disarmed; arm immediately before the first service mutation. Keep failed preparation side-effect free for running services.
- Verify: Exercise build/pull/security/protocol failure EXIT paths and require zero stop/start/up/recreate operations. Test an empty-host snapshot path with `set -u` as well.
- Do not: Rely only on disarming the security rejection branch; earlier preparation commands can also fail.

### Dependency audit passes but exact images contain vulnerabilities

- Symptom: Production `npm audit` is clear but Trivy reports HIGH/CRITICAL findings in the resulting images.
- Fast diagnosis: Inspect package ownership in the private report. Base-image npm CLI dependencies under `/usr/local/lib/node_modules/npm/` and OS packages are outside the application lockfile.
- Safe fix: Update the responsible trusted base/package through a source-controlled build, preserve lock integrity, rebuild and rescan the exact resulting image ID. Trivy 0.74 emits CycloneDX 1.7; support that real schema explicitly. A SearXNG image using an unsupported OS with no OS inventory remains incomplete even when Python findings are low.
- Verify: `deploy/verify-container-security.sh --mode candidate` must validate all distinct images for ID/platform/hash/age and vulnerability policy; after deployment run the running-image gate. Local arm64 scans do not cover a different amd64 build.
- Do not: Change the app lockfile solely for base-image npm findings, treat missing inventory as zero, upload raw reports containing ENV, or weaken the gate to make a scan green.

### npm or Alpine TLS failures look like missing dependencies

- Symptom: npm returns ECONNRESET, or Alpine says a package is missing after its CDN index download failed.
- Fast diagnosis: Read the preceding private build log for registry/index TLS failures before changing package names.
- Safe fix: Use the existing `SUBJECT_AGENT_NPM_REGISTRY` / `SUBJECT_AGENT_APK_MIRROR` build arguments with the reviewed mirrors; retain package signatures, TLS verification and lock integrity. Preserve the failed run and use task-specific candidate tags.
- Verify: All intended image targets build, then scan those exact IDs; a successful mirror download is not vulnerability acceptance.
- Do not: Disable TLS, change lockfiles to compensate for network errors, overwrite shared tags or repeatedly retry unavailable registries without a bounded diagnosis.

### Frontend batch unexpectedly rebuilds the large Word runtime

- Symptom: A visually focused release spends minutes reinstalling LibreOffice, CJK fonts, Poppler, or image tooling before the frontend build.
- Fast diagnosis: Compare the deployed commit with the new commit across the root lockfile, root/backend package manifests, backend source, Dockerfiles, and Compose. Any changed Docker input can invalidate the shared backend builder or runtime layers.
- Safe fix: If the changes are intentional, let the full build finish and preserve the single release identity. For the next pure frontend batch, keep backend/deploy dependency boundaries unchanged and retain the server build cache so those layers are reused.
- Verify: Build output reports cached backend/Word/image layers; the normal one-command deploy and standalone `verify-release.sh` still pass with the same 40-character commit.
- Do not: Cancel after services have started, prune caches before release, manually copy `dist` into the live container, or claim a frontend-only replacement as a full-stack deployment without separate source evidence.

### Docker API blocked locally

- Symptom: `npm run check` fails when the isolated MySQL test tries to access the local Docker socket.
- Fast diagnosis: Error mentions permission denied on the Docker API path.
- Safe fix: Rerun the same command with approval/escalation so the test can use Docker. Do not skip the isolated database suite.
- Verify: Isolated backend tests migrate from zero and report only the allowed Redis optional skip.

### Registry or base image transient failure

- Symptom: Production build cannot pull a base image or an external image registry is slow/unavailable.
- Fast diagnosis: Determine whether the server already has a usable cached image; inspect deploy script's registry/mirror fallback output.
- Safe fix: Prefer the scripted mirror/registry fallback and cached official images. Fix source-controlled deploy logic if fallback is missing.
- Verify: Rebuild through `deploy/一键部署.sh` and preserve rollback evidence.
- Do not: Manually replace images in production without landing the logic in source.

### Docker Hub returns EOF for a verified official image

- Symptom: A bounded pull from `registry-1.docker.io` fails with EOF before downloading the selected official image.
- Fast diagnosis: Obtain the exact index digest and supported platforms from Docker Library `official-images` and `repo-info`; inspect local image identity before retrying. A tag alone does not establish which bytes were verified.
- Safe fix: Try the public Docker Hub cache `mirror.gcr.io/library/<image>@sha256:<verified-index>` with the same digest and platform, using a bounded download. This worked for the Nginx candidate on 2026-09-24. Do not replace or prune shared tags to force success.
- Verify: Inspect the actual local `.Id` and platform, then scan the exact candidate. For Nginx, build the frontend and run `node scripts/verify-nginx-candidate.mjs sha256:<local-image-id>`; it verifies routing, headers, cache, SSE, scoped upload limits and a real browser against a synthetic upstream. Build and scan the final application image separately before release.
- Do not: Treat mirror availability, a successful pull, a base-image scan or this synthetic upstream as full application acceptance. Docker pulls succeeding does not prove that host-side Trivy can reach its vulnerability database registry.

### Offline frontend fallback silently reuses an older runtime

- Symptom: The Dockerfile pins an updated Nginx, but a registry failure selects an old application image or floating Nginx tag during fallback.
- Fast diagnosis: Read `build-frontend-resilient.sh` candidate selection and inspect local `RepoDigests`; an existing tag or executable nginx alone does not establish the selected runtime version.
- Safe fix: Read the approved digest from the Dockerfile, pass a same-digest mirror explicitly to the standard Compose build, and accept a local fallback only when its repository digest matches. Assemble by the inspected immutable local ID. Missing matching images must stop; do not resurrect old frontend tags to make the build pass.
- Verify: Inject only standard-build failure, then run the actual builder/assembly on an isolated output tag. Check complete assets and rejection of an empty-assets overlay, then run `verify-nginx-candidate.mjs <exact-id> --built-frontend`. Record the new ID and independently scan it before release; assembly does not inherit the base or another image's scan.
- Do not: Put the mirror switch only in the production env file and assume the build helper reads it, suppress failed shell checks with later successful commands, or treat an offline fallback as a guarantee that an empty machine has all Node/npm dependencies.

### An internal Docker network has no published gateway port

- Symptom: The probe container is running, but `docker port <owned-gateway> 80/tcp` reports no published port.
- Fast diagnosis: Inspect only the owned container's state and network settings. On the tested Docker Desktop backend, a network created with `--internal` suppresses the host port mapping.
- Safe fix: For this isolated gateway probe, use its disposable bridge with IP masquerading disabled and publish only a random `127.0.0.1` port. Keep the synthetic upstream on that owned network and deny external browser requests. This does not change production network configuration.
- Verify: Require a loopback mapping, all seven gateway checks, and successful cleanup of only the probe's named containers/network. Preserve failed attempts as diagnosis, not successful acceptance.
- Do not: Expose MySQL or the backend to work around the proxy test, reuse production networks, or disable isolation in production.

## Public Acceptance

### Historical ECS address times out on every public port

- Symptom: The project SSH identity is present locally, but the historical server address times out on TCP 22; HTTP ports 80, 443, and 8080 are unreachable as well.
- Fast diagnosis: Run bounded checks for 22/80/443/8080 and a short HTTP request. If all fail, do not rotate keys or claim an SSH configuration failure; classify the instance, public IP, security group, route, or host firewall as unavailable.
- Safe fix: Obtain the current ECS address or a replacement server, open only the required management source and web ports, install the project deploy public key, then verify the host fingerprint before syncing source. Keep the old private key local and do not copy server-owned env files into the repository.
- Verify: SSH with `BatchMode` and `IdentitiesOnly`, then check the deployment directory, server-owned `deploy/.env.production` presence/mode, Docker Compose, and release state using boolean/count output only.
- Do not: Repeatedly retry an unreachable address, disable host-key checking, expose port 22 to the whole internet, or recreate production from a source archive without a database backup and target-environment secrets.

### Ready reports degraded search while release queries return data

- Symptom: `/api-health/ready` returns `ok=true` with database/model healthy but `search=degraded`; SearXNG logs upstream engine errors even though the site remains usable.
- Fast diagnosis: Run standalone `verify-release.sh`, require both comprehensive and academic searches to return non-empty results, count Nginx 5xx, and classify SearXNG fatal/panic/traceback/timeout/upstream-status patterns without printing log lines.
- Safe fix: Keep the honest degraded state while at least one valid engine still serves each required search class. Repair or disable only the failing upstream engine through source-controlled SearXNG configuration; fail the release if both required search classes are empty or the public gateway returns 5xx.
- Verify: Standalone release verification passes both search classes, public ready still exposes the degraded category, Nginx 5xx is zero, and a later cooldown probe can show whether the upstream recovered.
- Do not: Force the health response to `reachable`, silence all SearXNG errors, print raw engine logs, or roll back an otherwise healthy site solely because one optional engine timed out.

### Public Playwright fails before admin/expert login

- Symptom: `public-acceptance` fails with "must explicitly set PUBLIC_ADMIN_USERNAME/PASSWORD" or expert equivalents.
- Fast diagnosis: The test is intentionally fail-closed before sending a privileged login request.
- Safe fix: Run the no-secret subset first. Run privileged read-only tests only through a protected secret input mechanism; run write/AI canaries only with explicit canary intent.
- Verify: No-secret public subset should pass and include credential safety contract, homepage, user login, data non-empty, mobile menu, ready probe, model selector, graph state, and anonymous rejection.
- Do not: Put passwords in shell command lines or documents.

## Evidence And Documentation

### New tRPC routes pass the manifest but fail the runtime role matrix

- Symptom: The route manifest and type checks pass, but the full backend run stops on an old expected endpoint or role-combination count.
- Fast diagnosis: Compare `access-control-manifest.test.ts`, `access-control-runtime-matrix.test.ts`, the research object manifest and `verify-conventions.mjs`. Adding a route requires reviewing both the declared access tier and the actual mounted guard.
- Safe fix: Register the new route's object permissions and direct database evidence, then update reviewed endpoint and four-role combination counts together. Before the full root run, execute the focused manifest and runtime matrix tests to catch this inexpensive mismatch.
- Verify: All actual guards execute for anonymous/user/expert/admin, object-denial tests preserve zero side effects, and the final `npm run check` passes. Record a failed earlier root run separately.
- Do not: Delete exact-count assertions, infer object authorization from a role tag alone, skip the matrix, or report the focused fix as a full root pass.

For a batch adding test fixtures or endpoints, run `npm run verify:secrets`, `npm run verify:conventions` and `npm run verify:tests` before the expensive final `npm run check`. These are preflight checks, not replacements for the complete gate. In particular, a pure target-validation test containing the literal `subject_agent_test` is included by the current structure checker and must use the repository's canonical isolated3307 example URL. Keep its network-denial assertions; do not weaken the checker or point it at daily3306 to make the gate pass.

### Isolated browser acceptance loses the project's CSS pipeline

- Symptom: Browser business assertions pass, but screenshots from an isolated source copy have incorrect spacing, panels or dialogs despite the normal preview looking correct.
- Fast diagnosis: Compare the copied frontend inputs with the normal application, especially `postcss.config.js` and `tailwind.config.ts`. Plain CSS can still render while utility classes silently disappear.
- Safe fix: Copy the existing style configuration into the isolated source snapshot and assert a few actual computed styles on the affected review panel and modal. Freeze product source before the final run and record source drift.
- Verify: Rerun only the affected real browser scenarios at desktop and touch widths, inspect the resulting PNGs, and require no source drift. Keep earlier business results with an explicit note that their screenshots were not accepted as final visual evidence; do not sum the rerun with the earlier cases.
- Do not: Adjust product layout to compensate for a broken test snapshot, accept class names as proof of rendered styles, or describe a fixture-only pass as real API/database acceptance.

### A regression gate depends on Git history absent from a source delivery

- Symptom: The repository test passes locally, but the same test in an archived source directory fails with `not a git repository` when loading an old release gate.
- Fast diagnosis: Search the new test helpers for runtime `git show` or a hard-coded historical commit dependency; deployment source from `git archive` intentionally omits `.git`.
- Safe fix: Retain the smallest exact historical script fragment as a fixture with its source commit, path, original-file hash and fragment hash. Verify its bytes once against the historical source during development, then read the fixture during tests.
- Verify: Run the release-gate regression in a temporary source directory without `.git`; old compatible schema must still pass and the new incompatible schema must still fail.
- Do not: Ship repository history merely to satisfy one fixture, hand-reimplement the old gate as a mock, or skip the compatibility regression in delivered source.

### Documentation hash/timestamp loop

- Symptom: After documenting the exact commit or "latest rollback point," committing the documentation changes makes the recorded value stale; redeploying creates another timestamp.
- Fast diagnosis: The evidence text self-references a mutable commit or deploy timestamp.
- Safe fix: Use stable wording such as "current Git commit is bound in server release-state" and keep live evidence in command output or release-state rather than chasing a new doc commit.
- Verify: Worktree is clean; remote `source-commit-current` matches the deployed commit when a deployment was actually needed.
- Do not: Restart production only to update a docs-only self-reference.
