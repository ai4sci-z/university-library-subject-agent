---
name: orchestrate-deepseek-research
description: Build or review a durable DeepSeek-powered research-writing agent with versioned plans, structured JSON, thinking-mode tool calls, long-document retrieval, memory, evidence, retries, and human approval. Use for literature research, multi-document synthesis, follow-up correction, planner/executor loops, Word-ready text, long context, or Claude/Codex-style scientific writing workflows.
---

# Orchestrate DeepSeek Research

Read [references/research-runtime.md](references/research-runtime.md) before implementing a planner, tool loop, memory layer, or long-context prompt.

## Runtime contract

1. Convert the request into a versioned JSON plan with objective, constraints, deliverables, evidence requirements, hard budgets, success criteria, and a dependency DAG.
2. Validate JSON locally. Reject duplicate nodes, unknown or cyclic dependencies, invalid budgets, empty content, truncated output, and schema drift before persistence.
3. Persist the immutable plan version, node state, input snapshot hashes, model/mode, prompt version, tool request, safe tool result metadata, retry count, and checkpoint.
4. Execute only ready DAG nodes under per-node token, cost, time, tool-call, and concurrency budgets.
5. Require user approval for ambiguous scope, costly expansion, external effects, or final artifact acceptance. Resume from `waiting_for_user` without restarting completed nodes.
6. For thinking-mode tools, save and replay assistant `reasoning_content` exactly as the provider contract requires, but never show or audit it as final text.
7. Build context in a stable order: policy → objective/corrections → current artifact → active node → evidence → compressed memory → latest user input. Record why each item was included or dropped.
8. Persist memory evidence before semantic compilation. Bind each accepted correction, preference, decision, or run summary to its exact project/user scope and immutable source event or artifact span. Treat summaries, semantic nodes, and retrieval indexes as versioned, rebuildable projections rather than authority.
9. Keep contradictory memories explicit. Preserve source evidence, authority, valid time, supersedes/conflicts links, and unresolved status; never silently overwrite an earlier fact or let the model adjudicate an ambiguous conflict without a deterministic rule or human decision.
10. Keep large corpora outside the prompt. Parse to blocks/chunks, generate hierarchical summaries, use hybrid retrieval/reranking/diversity, and attach claim-level evidence spans.
11. Before bounded multi-agent or multi-stage research begins, persist an acceptance contract: required artifacts, source classes, evidence coverage, allowed writes, budgets, and gate criteria. Completion requires evidence-backed gate verdicts; non-blocking findings need a follow-up task or explicit deferral reason.
12. Make revisions proposal-based: produce reason, evidence, and diff; let the user accept/reject; rerun only changed nodes and their downstream dependants.
13. Verify final text for citation coverage, unsupported claims, contradictions, temporal anomalies, repetition, terminology drift, and Word reopen/render integrity when Word is requested.

## Model routing

- Fast mode: clarification, classification, lightweight rewrite, short summaries, and user-facing progress.
- Thinking mode: plan generation, evidence synthesis, contradiction resolution, and bounded review.
- JSON mode: internal plans, tool arguments, scorecards, and revision proposals only; never expose raw internal JSON as the user answer.
- Tool calls: retrieval and project-scoped read operations first; external writes require explicit permission, idempotency keys, audit metadata, and durable checkpoints.
- Long context: use only a deliberately assembled evidence packet. Do not send the full library or full chat history because the advertised context window is large.
