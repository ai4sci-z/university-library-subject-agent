---
name: prevent-subject-agent-secret-leaks
description: Prevent and diagnose credential leakage across this research-agent repository, Git history, environment examples, Docker Compose, deployment transfer, browser bundles, API errors, logs, test artifacts, and AI observability. Use when adding provider keys, deploying, committing, rotating credentials, sharing logs, or investigating suspected exposure.
---

# Prevent Subject Agent Secret Leaks

Read [references/secret-lifecycle.md](references/secret-lifecycle.md) before rotating or responding to a real exposure.

## Workflow

1. Map secrets by provider, environment, consumer container, owner, rotation path, and allowed storage location.
2. Scan tracked files, staged changes, Git history, built frontend assets, Docker build context, reports, screenshots, and logs. Redact findings in all output.
3. Require examples to contain empty values or unmistakable placeholders. Never copy production values into tests.
4. Ensure deployment sync excludes local `.env` files and preserves the server-owned `deploy/.env.production` with mode 600.
5. Pass each secret explicitly only to the container that needs it. Do not use frontend build arguments, image layers, command-line echo, or public health responses.
6. Add a CI gate with Gitleaks or an equivalent deterministic scanner. Treat allowlists as reviewed exceptions, never as a way to silence unknown findings.
7. Scan production logs using match counts only; never print matching lines.
8. If exposure is confirmed, revoke first, issue a new credential, update source-controlled variable plumbing, recreate affected containers, verify, and document only fingerprints/timestamps.

## Rules

- Never expose a complete key, cookie, token, JWT secret, database URL, OAuth secret, HMAC user-isolation value, prompt, answer, or provider error body.
- Do not rewrite shared Git history without explicit coordination.
- Do not assume a historical credential is inactive; verify with the provider or rotate it.
- Do not store scanner reports containing secret material in Git.
- A secret present in `.env.production` but absent from Compose is a failed deployment, not a configured integration.

## Release gates

- Tracked and staged scans return zero unresolved secrets.
- Frontend assets contain no provider host/key/private model metadata beyond approved public labels.
- Container environment presence is checked as boolean/length only.
- Backend logs have zero matches for project key patterns, authorization headers, raw provider errors, prompt/answer fields, and pseudonymous provider user IDs.
