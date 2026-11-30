---
name: operate-deepseek-production
description: Deploy, verify, observe, troubleshoot, and roll back a production DeepSeek channel. Use when DeepSeek works locally but not online, the selector is unavailable, streams are slow or interrupted, an API key or container changed, a 401/402/429/5xx appears, or a release requires public smoke tests and persisted acceptance evidence.
---

# Operate DeepSeek Production

Read [references/production-runbook.md](references/production-runbook.md) before changing a live environment.

## Release workflow

1. Confirm the intended commit, dirty files, deployment target, compose project, public origin, and rollback mechanism.
2. Run local build, unit/integration tests, stream contract tests, secret scan, and deployment config validation.
3. Verify the production secret file contains non-empty DeepSeek API and dedicated user-isolation secrets without printing either value.
4. Deploy immutable source or images while excluding local `.env`, build outputs, reports, and untracked credentials.
5. Recreate the backend container; a process restart alone may retain the old environment.
6. Wait for every service health check, then inspect backend logs using redacted queries.
7. Test public login, model visibility, fast stream, thinking stream, follow-up correction, interrupted-stream recovery, and usage persistence.
8. Exercise one safe failure from each retry class with mocks or a staging route; never corrupt the live key to test 401.
9. Persist rollback ID, source commit, image digests, database migration count, public URL, timestamps, latency, usage source, cache hits, and test result.
10. If any gate fails, roll back the application while preserving databases and uploaded assets, then record the exact safe failure category.

## Operating rules

- Never echo keys, complete provider error bodies, prompts, answers, cookies, tokens, or pseudonymous `user_id` values.
- Distinguish provider failure from application failure: check `/models`, direct minimal chat, container environment presence, application adapter, and public reverse proxy in that order.
- Treat 402 as a balance problem, 401 as authentication, 429 as concurrency/rate pressure, and 500/503 as transient provider faults.
- Do not claim “上线” until the public application uses the new container and passes a real model stream.
- Do not edit production only. Every fix must land in source-controlled deployment code so the next clean server remains reproducible.
