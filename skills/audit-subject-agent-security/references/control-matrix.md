# Project security control matrix

## Surfaces

| Surface | Required controls | Evidence |
|---|---|---|
| `/auth/*` and login tRPC | generic failure, account/IP rate limit, token rotation and expiry | two valid roles, invalid login, expired/tampered token |
| `/api/chat/stream` | authenticated SSE, model allowlist, request-id idempotency, quota, redacted errors | disconnect/reconnect, duplicate request, invalid model |
| research corpus | owner checks, size/type/path validation, object-store isolation, revoke semantics | user A/B isolation and post-revoke denial |
| expert workspace | expert-only procedures plus consultation ownership | user/expert/admin matrix |
| admin procedures | server-side admin middleware for every mutation and sensitive query | user and expert receive 403 without effects |
| health endpoints | minimum operational state only | no version, env, key, DB URL, stack, or dependency detail |
| public frontend | CSP/frame/MIME/referrer/permissions headers; no source maps or secret config | header test and asset inspection |

## Required adversarial cases

- Anonymous access, wrong role, another user's object, nonexistent object, malformed ID, duplicate request, and concurrent request.
- Extra JSON fields, oversized strings, unsupported content types, encoded path traversal, and file polyglots using harmless fixtures.
- JWT with changed payload, bad signature, expired time, wrong session version, and token after logout/password change.
- SSE reconnect with the same request ID must produce one stored answer and one quota charge.

## Status policy

- `401`: no valid current session.
- `403`: authenticated but function is forbidden.
- `404`: resource hidden or absent; use consistently for cross-user objects.
- `409`: idempotency or state conflict.
- `422`/`400`: structurally invalid input, consistently selected.
- `429`: rate or quota limit.
- Never return 200 with an error object.

## Project gates

- Run backend contract/unit tests, Playwright role tests, database side-effect assertions, and `npm run check`.
- Public production tests must use seeded project accounts and reversible records only.
- Logs and reports must redact tokens, cookies, prompts, answers, user IDs, email addresses, provider request bodies, and upstream raw errors.
