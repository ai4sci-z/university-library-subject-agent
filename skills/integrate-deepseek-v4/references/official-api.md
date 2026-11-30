# DeepSeek V4 official API snapshot

Verified against the official documentation and the project owner's authenticated account on 2026-08-08. Recheck every changeable value before release.

## Stable contract

- OpenAI-compatible base URL: `https://api.deepseek.com`
- Anthropic-compatible base URL: `https://api.deepseek.com/anthropic`
- Model discovery: `GET /models`
- Chat Completions: `POST /chat/completions`
- Current aliases: `deepseek-v4-flash`, `deepseek-v4-pro`
- Flash currently resolves to `DeepSeek-V4-Flash-0731`.
- The authenticated `/models` response exposes `deepseek-v4-pro`; it does not expose a separate `deepseek-v4-pro-0807` ID. Use the stable alias unless the official API itself returns a versioned ID.
- Both models support thinking/non-thinking, JSON Output, Tool Calls, 1M context, and up to 384K output.
- Responses API currently supports Flash; keep it outside the stable project path until its persistence and stream contracts pass separately.

## Request details

- Thinking defaults on with effort `high`; control it with `thinking.type` and `reasoning_effort`.
- Thinking mode ignores `temperature`, `top_p`, `presence_penalty`, and `frequency_penalty`.
- Non-tool follow-up rounds do not need old reasoning. Tool-call rounds must preserve and replay `reasoning_content`.
- JSON Output requires `response_format={"type":"json_object"}`, the word `json`, an output example, enough tokens, and recovery for possible empty content.
- Strict tool schemas use `/beta`, require every object property, require `additionalProperties:false`, and support only the documented JSON Schema subset.
- `user_id` must match `[a-zA-Z0-9\-_]+`, be at most 512 characters, and contain no personal information.
- Long-wait responses may include blank-line or SSE `: keep-alive` traffic; parsers must accept it as activity.

## Reliability and cost

- 400 format, 401 auth, 402 balance, 422 parameters: do not blindly retry.
- 429 concurrency/rate, 500 internal, 503 overloaded: bounded retry before visible output and then cross-provider fallback.
- Context disk caching is automatic and best-effort. Observe `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens`.
- Current Flash concurrency limit is documented as 2500 per account; account rather than key is the quota boundary.
- Current Pro pricing snapshot: CNY 0.025/M cached input tokens, CNY 3/M uncached input tokens, and CNY 6/M output tokens. Pro is manual-select only in this project so fallback cannot silently incur the higher cost.
- Prices, peak multipliers, concurrency, context, output limits, versions, and API support are mutable facts. Snapshot them in operations data rather than hard-coding them as timeless truths.

## Primary sources

- https://api-docs.deepseek.com/zh-cn/
- https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
- https://api-docs.deepseek.com/zh-cn/quick_start/rate_limit/
- https://api-docs.deepseek.com/zh-cn/quick_start/error_codes/
- https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/
- https://api-docs.deepseek.com/zh-cn/guides/json_mode/
- https://api-docs.deepseek.com/zh-cn/guides/tool_calls/
- https://api-docs.deepseek.com/zh-cn/guides/kv_cache/
