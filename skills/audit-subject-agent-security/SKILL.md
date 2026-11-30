---
name: audit-subject-agent-security
description: Audit and harden this research-agent Web application across authentication, session lifecycle, role and object authorization, mass assignment, input validation, rate limiting, security headers, uploads, SSE, and sensitive response exposure. Use when adding or reviewing routes, tRPC procedures, login or OAuth flows, admin/expert/user boundaries, research uploads, public deployment, or security regression tests.
---

# Audit Subject Agent Security

Read [references/control-matrix.md](references/control-matrix.md) before changing authentication, authorization, uploads, or public routing.

## Workflow

1. Fix scope: use an isolated test database for writes. On production, run read-only or reversible checks only.
2. Inventory frontend routes, Hono endpoints, tRPC procedures, health routes, uploads, SSE, and admin operations.
3. Build a role matrix for anonymous, user A, user B, expert, and admin. Test the same endpoint under every role.
4. For every resource ID in a path, query, or body, replay user A's request with user B's ID. Assert both status and absence of side effects.
5. Send unexpected privileged fields such as `role`, `status`, `ownerId`, and `verified`; require explicit server-side allowlists.
6. Verify token expiry, revocation, password-change invalidation, single-session semantics, consistent 401/403 behavior, and generic login failures.
7. Verify upload size/type/path handling, SSE authentication and reconnect idempotency, login/LLM/upload rate limits, and error redaction.
8. Audit CSP, framing, MIME sniffing, referrer, permissions, cache, and cookie attributes. Do not enable HSTS until HTTPS is the only supported public origin.
9. Create a failing automated test before a fix, then test the adjacent class of endpoints after the fix.
10. Persist evidence without tokens, cookies, prompts, answers, personal data, provider bodies, or destructive payloads.

## Safety boundaries

- Test only systems and accounts explicitly in scope.
- Do not brute force, run denial-of-service tests, scan unrelated hosts, or access real users' data.
- Prefer source-level tests and an isolated database to active exploitation.
- Never print credentials or complete JWTs; compare only booleans, fingerprints, expiry, and status classes.
- Treat a 2xx cross-user read/write as P0. Treat bypassable admin/expert functions or secret leakage as P0.

## Acceptance output

Record endpoint, role, expected/actual status, side-effect assertion, regression test, severity, and remediation. A release passes only when authentication, authorization, database effects, and browser-visible behavior agree.
