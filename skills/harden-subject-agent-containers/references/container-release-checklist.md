# Container and supply-chain release checklist

## Build and provenance

- Base images use trusted publishers and immutable digests; record architecture.
- Lockfiles are committed and production installs are deterministic.
- Build context excludes `.git`, local env files, reports, uploads, backups, and node_modules.
- Produce SBOM for backend and frontend images; retain digest and scanner metadata, not secrets.
- Scan application dependencies, OS packages, Dockerfiles, Compose, and final images.

## Runtime isolation

- Only frontend/reverse proxy publishes a public port.
- MySQL, Redis, SearXNG, backend, and worker use a private Compose network.
- Containers declare non-root user where feasible, `no-new-privileges`, dropped capabilities, explicit writable volumes/tmpfs, PID/memory/CPU limits, and log rotation.
- Health checks exercise real readiness without revealing internals.
- Persistent volumes are named and excluded from application rollback/destructive cleanup.

## CI/CD supply chain

- Third-party actions pin full commit SHA; comments record the human-readable release.
- Workflow `permissions` default to read-only and elevate per job only.
- Pull-request data is passed through environment variables, not interpolated into shell.
- Forked pull requests cannot access deployment secrets.
- Package names and registries are explicit; private/public dependency confusion is prevented.

## Release evidence

- Source commit and deployment timestamp.
- Previous and new backend/frontend image digests.
- Migration/table count and pre-migration backup identifier.
- Six-service health and public `/api-health/ready` result.
- Public login, model selector, real fast/thinking SSE, reconnect, and admin metrics tests.
- Rollback command/path verified without altering data volumes.
