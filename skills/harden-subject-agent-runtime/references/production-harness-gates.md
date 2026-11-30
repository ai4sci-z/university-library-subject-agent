# Production Harness Gates

Use this matrix for design, review, implementation, and release acceptance. Scale the evidence to the
blast radius, but do not delete a gate merely because the happy path works.

## 1. Tool RPC and External Effects

| Gate | Required contract | Minimum evidence |
|---|---|---|
| Identity | Stable tool name, schema version, actor, project/run/node, request ID | Schema tests and trace sample |
| Side effects | `read`, `idempotent-write`, `keyed-write`, or `non-repeatable` | Registry assertion for every tool |
| Deadlines | Connect, first-byte, idle, operation, node, run, and session deadlines | Timeout tests at each boundary |
| Errors | Auth, validation, conflict, rate limit, timeout, transport, provider, malformed, cancelled | Typed error contract and metrics |
| Retry | Retry only approved transient classes; exponential backoff with jitter and cap | Fault injection and attempt ledger |
| Idempotency | Stable key binds actor, operation, target, payload hash, and validity window | Same-key replay and changed-payload rejection |
| Unknown outcome | Freeze pessimistic usage/effect until provider reconciliation | Timeout-after-dispatch test |
| Circuit breaker | Scoped by provider/tool/operation, with half-open probe and visible state | Open/half-open/recovery tests |
| Rate limit | Per user/project/provider/tool plus global protection | Boundary and distributed-counter tests |
| Response validation | Size cap, schema validation, provenance, untrusted-content boundary | Oversize, malformed, injection fixtures |

For non-repeatable external effects, require human confirmation immediately before dispatch and an
operator-visible reconciliation path. A local idempotency key is not proof that the remote service
implements exactly-once behavior.

## 2. Concurrency, Streaming, and Backpressure

- Keep blocking filesystem, database, parsing, and network work off the event loop or isolate it in a
  bounded worker pool.
- Bound connection pools, active model calls, queue depth, fan-out, per-run parallelism, and buffered
  SSE bytes. Define reject, delay, degrade, or shed behavior for every saturated boundary.
- Propagate cancellation from user/session/run/node to queued work and active calls. Cancellation must
  not convert an unknown dispatched effect into unused budget.
- Bind SSE recovery to owner, session, request ID, event cursor, and authoritative persisted final
  output. Reconnect must not duplicate the question, quota, tool effect, or artifact commit.
- Test clean EOF, abrupt disconnect, slow consumer, worker crash, Redis loss, database pool exhaustion,
  provider stall, and simultaneous reconnect.
- Run a bounded soak with real pools and metrics. One client and mocked network calls do not establish
  concurrency safety.

## 3. State, Checkpoint, and Takeover

Persist immutable input/version hashes before execution. Store state transitions, attempts, leases,
heartbeats, checkpoints, output hashes, and terminal reasons transactionally.

Require:

- one authoritative run state machine and legal-transition tests;
- lease owner plus expiry, heartbeat, and compare-and-swap on every commit;
- monotonic attempts and explicit stale/superseded/cancelled semantics;
- checkpoint compatibility version and enough data to resume without replaying committed effects;
- takeover tests after crash at pre-dispatch, post-dispatch/pre-receipt, post-receipt/pre-commit, and
  post-commit/pre-ack boundaries;
- revocation and version-drift checks repeated at commit time, not only at task start;
- projections, caches, and memory indexes rebuildable from authoritative records.

## 4. Loop and Orchestration Limits

Every loop must enforce all applicable limits server-side:

| Budget | Failure prevented |
|---|---|
| Step and model-call count | Infinite reasoning or planner churn |
| Tool-call count and per-tool cap | Repeated expensive or destructive actions |
| Repeated-action signature | Exact livelock |
| No-progress window | Semantic livelock with changing text |
| Wall time and per-node deadline | Hung tasks and abandoned sessions |
| Input/output/reasoning token limits | Context explosion and unbounded generation |
| Reserved and actual cost | Spend beyond project/user/run policy |
| Queue/concurrency/fan-out | Resource exhaustion and multi-agent storms |
| Context/source count | Retrieval flooding and prompt dilution |
| Human approval | External effects and artifact acceptance without consent |

Completion requires service-side artifact/evidence/schema checks. The model saying `done` is only a
proposal to terminate. Detect circular hand-offs, repeated messages, dependency deadlock, orphaned
children, and parent cancellation in any multi-worker or multi-agent flow.

## 5. Observability, Cost, and Privacy

Propagate W3C-compatible trace context or an equivalent stable trace ID across HTTP, tRPC, queue rows,
workers, model adapters, retrieval, tools, SSE, and artifact transactions.

Record safe dimensions: public provider/model alias, operation, prompt/schema/skill versions, status,
error class, attempts, queue time, connect/TTFT/idle/total latency, token categories, cache usage,
reserved/actual cost, breaker state, and terminal reason.

Aggregate by run, project, user scope, model alias, tool, and time window with authorization and
cardinality limits. Never log raw credentials, authorization headers, prompts, answers, private source
text, hidden reasoning, provider user IDs, raw provider errors, or unrestricted request/response bodies.

Define SLOs and alerts for success rate, stuck runs, queue age, lease expiry, retry amplification,
breaker open duration, TTFT/total latency, unknown dispatch outcomes, token/cost burn, and recovery
success. An unowned dashboard is not an operational control; assign response and rollback actions.

## 6. Release Evidence

At minimum, collect:

1. Static contract and secret scans.
2. Unit tests for classification, schemas, transitions, budgets, and sanitization.
3. Real database/Redis integration tests for CAS, leases, concurrency, retries, and recovery.
4. Adapter tests for malformed, empty, truncated, slow, rate-limited, and failed upstream responses.
5. Failure injection at dispatch and commit boundaries.
6. Browser tests for streaming, disconnect recovery, cancellation, human gates, and persisted results.
7. Formal evaluation tied to model/prompt/skill/tool versions and immutable cases.
8. Production health, public smoke, trace/usage/cost evidence, log leak counts, and rollback readiness.

Report failed attempts and boundary conditions. Mark completion only for the behavior supported by the
evidence; keep scale, provider, model-quality, and multi-agent claims separate.
