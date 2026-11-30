---
name: harden-subject-agent-runtime
description: Audit and harden this research agent as a production backend system across tool RPC contracts, timeouts, retries, idempotency, circuit breakers, rate limits, async concurrency, backpressure, persisted state, crash recovery, loop termination, trace propagation, token and cost budgets, SLOs, failure injection, and evaluation. Use when adding or reviewing tools, model providers, SSE streaming, queues or workers, Planner/Executor loops, multi-agent coordination, long-running recovery, production reliability, observability, or incident fixes.
---

# Harden Subject Agent Runtime

Treat the model as one unreliable dependency inside a distributed backend. Preserve the project's
authority, evidence, permission, artifact, and human-approval boundaries while hardening failure paths.

Read [references/production-harness-gates.md](references/production-harness-gates.md) before changing
shared runtime behavior or declaring a production reliability task complete.

## Workflow

1. Map the real execution path from API entry through queue, worker, model, retrieval, tools, storage,
   SSE, and final artifact. Identify the authoritative state at every boundary.
2. Inventory existing controls from source, migrations, tests, dashboards, and production evidence.
   Classify each gate as proven, partial, absent, or unverified. Do not infer absence from the article
   or infer completion from a class/function name.
3. Classify every remote action by side effect: read-only, idempotent write, keyed write, or
   non-repeatable external effect. Bind retries to that classification.
4. Define layered deadlines, cancellation propagation, retryable error classes, jittered backoff,
   circuit-breaker scope, rate limits, concurrency leases, queue bounds, and overload behavior.
5. Make persisted state authoritative. Use immutable inputs, request hashes, leases, CAS, checkpoints,
   monotonic attempts, and explicit terminal states so refreshes and crash takeover cannot repeat work.
6. Bound every loop with steps, repeated-action and no-progress detection, wall time, model/tool calls,
   tokens, cost, concurrency, and human-approval gates. The model cannot self-certify completion.
7. Propagate one trace identity across API, queue, worker, model, retrieval, tools, SSE, and artifact
   commit. Record safe metadata, never prompts, answers, credentials, hidden reasoning, or raw provider
   errors in operational logs.
8. Add deterministic contract tests, real persistence tests, failure injection, concurrency soak,
   disconnect/recovery tests, formal evaluation, and production verification proportional to risk.
9. Update the existing authoritative task IDs and honest completion boundary. Do not create a parallel
   reliability roadmap when an existing P0/P1 item owns the work.

## Non-Negotiable Invariants

- Never retry a side effect unless an end-to-end idempotency contract or explicit reconciliation path
  proves that repeating it is safe.
- Never release reserved usage as unused after dispatch when the provider outcome is unknown.
- Never let a stale worker commit after lease loss, cancellation, membership revocation, source
  withdrawal, plan-head change, or artifact-version change.
- Never treat a timeout, empty tool result, malformed model object, SSE disconnect, or provider 5xx as
  a successful empty answer.
- Never rely on in-memory state for a task that must survive refresh, restart, or worker takeover.
- Never permit unbounded queues, fan-out, context growth, retries, tool calls, tokens, cost, or runtime.
- Never expose provider endpoints, raw model IDs, keys, trace payloads, private text, or hidden reasoning
  to the browser, reports, logs, or test artifacts unless the product contract explicitly requires a
  safe public alias.
- Never claim reliability from one successful request, a green UI, model self-report, unit tests alone,
  or a mock replacing the production dependency under test.

## Project Mapping

Reuse the established task owners:

- `P0-00C`: formal evaluation, trace, usage, cost, Judge, and production baselines.
- `P0-00D`: cross-cutting Harness and Loop reliability gate.
- `P0-03A`: ingestion queue, checkpoint, backpressure, and scale SLO.
- `P0-04`: tool capabilities, side-effect classes, authorization, and idempotency.
- `P0-05/P0-06`: Planner/Executor budgets, recovery, replan, and human control.
- `P1-03B/C/D`: authoritative memory, context compaction, conflict, and forgetting.

Record a finding under the narrow owner and use `P0-00D` as the shared acceptance layer. A shared gate
does not erase the implementation task's original owner.

## Output

Lead with:

1. Current proven controls and their evidence.
2. Highest-risk gaps, failure mechanism, owner task ID, and acceptance evidence required.
3. The smallest coherent implementation slice.
4. Tests run, production evidence obtained, and residual risk.

Separate `implemented`, `tested locally`, `deployed`, and `proven in production`. Keep unknowns unknown.
