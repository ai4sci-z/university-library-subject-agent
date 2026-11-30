---
name: integrate-deepseek-v4
description: Safely integrate, upgrade, or diagnose DeepSeek V4 Flash/Pro through the official API. Use for official endpoint or model migration, fast/thinking modes, streaming reasoning_content, JSON output, tool calls, Responses/Anthropic compatibility, context caching, user_id isolation, pricing, or 400/401/402/422/429/5xx failures.
---

# Integrate DeepSeek V4

Treat the live official documentation and authenticated `GET /models` response as authoritative. Read [references/official-api.md](references/official-api.md) before changing model aliases, limits, pricing, protocol support, or request parameters.

## Workflow

1. Inspect the model registry, adapter, stream parser, retry policy, secret injection, usage persistence, tests, and deployment files.
2. Keep `https://api.deepseek.com` and model IDs server-side. Never accept a provider URL, raw model ID, secret variable name, or key from the browser.
3. Put keys only in ignored environment or secret stores. Never print response error bodies, prompts, model answers, or keys during probes.
4. Run `DEEPSEEK_API_KEY=... node scripts/probe-deepseek.mjs`. Record only status, latency, model, finish reason, token counts, and safe error category.
5. Route ordinary chat to `deepseek-v4-flash` with `thinking.type=disabled`; route difficult research planning to thinking mode with an explicit effort budget.
6. Parse `reasoning_content` separately from final `content`. Treat reasoning and SSE keep-alive comments as connection activity without exposing hidden reasoning as the answer.
7. Pass a pseudonymous HMAC-derived `user_id`; never use an internal ID, username, email, project title, or conversation text.
8. For JSON Output, include the word `json`, a concrete example, adequate `max_tokens`, local schema validation, and bounded recovery for empty or truncated content.
9. For thinking-mode tools, preserve the assistant `reasoning_content` across every tool round. Validate arguments locally and persist step state before external effects.
10. Recreate production containers after secret changes, test the public selector and real stream, and record rollback ID, image digest, model, mode, TTFT, finish reason, usage, cache hits, and safe failure category.

## Capability selection

- Keep Chat Completions as the stable project path.
- Evaluate Responses API separately for Flash-only workflows; do not silently migrate stored conversations.
- Use the Anthropic-compatible endpoint only for an explicit client compatibility need.
- Keep beta strict tools and FIM behind separate feature flags and compatibility tests.
- Treat 1M context as a hard ceiling, not a reason to send an entire corpus. Use hierarchical summaries, hybrid retrieval, evidence packets, and per-node budgets.
- Context caching is automatic. Improve stable prefixes and observe hit/miss tokens; do not invent a cache switch.

## Production gates

- `/models` contains the configured alias and a minimal non-stream call returns non-empty final content.
- Fast mode emits no reasoning; thinking mode handles reasoning without returning it as final text.
- SSE framing ignores comments, resets idle timeout on activity, records TTFT/finish reason/usage, and never duplicates visible output after retry.
- 400/401/402/422 are non-retryable; 429/500/503 use bounded jitter and a scoped fallback before visible text starts.
- Public model metadata leaks no provider endpoint, raw model ID, key, secret name, or pseudonymous `user_id`.
- Production logs and audit rows contain no prompt, answer, key, raw error body, or personal identifier.
