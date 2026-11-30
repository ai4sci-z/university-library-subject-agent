# Durable research runtime

## Plan state

Use immutable plan versions. A node moves through `pending`, `ready`, `running`, `waiting_for_user`, `succeeded`, `failed`, `cancelled`, or `superseded`. Lease running work with compare-and-swap ownership and checkpoints so a process restart can resume safely.

Each node records:

- dependency keys and input snapshot hashes;
- model alias, thinking mode, prompt/schema version, and budgets;
- tool name, validated argument hash, idempotency key, and safe result metadata;
- retry count, failure category, checkpoint, output artifact/revision ID, and evidence IDs.

## Tool loop

Limit tool rounds and repeated signatures. Persist the assistant tool-call message and its `reasoning_content` before invoking a tool. Validate arguments and permissions, run the tool idempotently, persist the result metadata, then replay the complete tool round to the model. Never treat a model tool request as authorization for an external write.

## Context and cache shape

Keep stable material first so automatic prefix caching can work:

1. policy and stable system contract;
2. project objective, terminology, and accepted corrections;
3. immutable plan and active node contract;
4. current artifact/revision excerpt;
5. claim-level evidence packets;
6. compressed episodic/semantic memory;
7. latest user input.

Record included/dropped item IDs, token estimates, evidence coverage, and compression lineage. Use `user_id` isolation so one user never shares a provider cache namespace with another.

## Memory fabric contract

Use an append-only, project-scoped evidence ledger as the authority for durable memory. A memory event records actor, project/user visibility, event time, source object or artifact revision, exact source offsets, content checksum, and revocation generation before any semantic processing begins. Do not persist hidden reasoning, raw provider bodies, secrets, or unrestricted tool payloads as memory.

Compile semantic memory asynchronously into versioned, rebuildable projections. Projection rows must retain exact source anchors and a derivation/configuration version. Search and context assembly must fail closed when the project ACL, source visibility, revocation generation, or projection generation is stale. Rebuilding an index must not require re-ingesting the original conversation or changing the authoritative ledger.

Represent contradictions as conflict sets instead of destructive updates. Keep authority, valid time, supersedes/conflicts relations, and one of `active`, `superseded`, `pending_conflict`, or `tombstoned`. Apply deterministic authority/time rules only when the rule is unambiguous; otherwise require a user decision. Forget and revoke operations must propagate to semantic projections, caches, context packets, and active runs while retaining only the audit-safe hashes required by policy.

Memory retrieval is another input to the existing context packet, never a bypass around it. Apply project/user scope, reference-time and conflict filters before hybrid retrieval; then record selected/dropped reasons, token estimates, source coverage, and the exact memory evidence IDs in the packet manifest.

## Research acceptance contract

Persist the contract before starting bounded research or review. It includes:

- objective, allowed scope, required source classes, deliverables, and claim-to-evidence expectations;
- allowed read/write targets, external-processing consent, hard model/tool/time/cost/iteration budgets, and stop conditions;
- required artifacts, commands or smokes, and independent citation/methodology/revision gates;
- gate verdict schema with `passed`, `accepted_with_notes`, or `rejected`, plus evidence IDs and blocking/non-blocking findings.

Do not accept “the agent says it is done” as completion. Every blocking finding must be repaired and re-gated. Every non-blocking finding must have an owned follow-up or an explicit deferral reason. Keep agent count, parallelism, turns, replans, tokens, cost, and wall time bounded; never adopt an unlimited loop or permission-bypass mode for a multi-tenant research product.

## Acceptance

- Crash/restart continues from the last safe node without duplicating effects.
- A changed node invalidates only itself and transitive downstream nodes.
- Unsupported claims cannot be promoted to a final artifact.
- Follow-ups preserve objective and accepted corrections without replaying the full conversation.
- Budget exhaustion becomes an explicit partial result or user decision, never silent truncation.
- Final text is readable prose with traceable citations; internal plans, reasoning, and tool metadata remain internal.
- A semantic index can be deleted and rebuilt from the memory ledger without changing the effective authorized memory view.
- Contradictory or revoked memory never disappears through silent overwrite and never enters a context packet as an unqualified current fact.
- A research run cannot be marked complete until its persisted acceptance contract and required gates have evidence-backed verdicts.
