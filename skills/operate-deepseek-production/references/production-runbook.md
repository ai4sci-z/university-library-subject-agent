# Production acceptance runbook

## Preflight

- Pin source commit and record the previous image digests or release identifier.
- Validate compose configuration and migrations without printing interpolated secrets.
- Confirm DeepSeek API and dedicated HMAC isolation variables are present using length/boolean checks only.
- Pass build, tests, secret scan, stream framing, error-classification, and selector-redaction gates.

## Public smoke sequence

1. Load health endpoint and public frontend.
2. Sign in with a test account and confirm session remains valid for SSE.
3. Inspect the model selector; both fast and thinking entries must be visible without infrastructure metadata.
4. Ask a deterministic short question in fast mode; record TTFT, finish reason, non-empty final content, and provider usage.
5. Ask a bounded research-planning question in thinking mode; confirm progress remains active and reasoning is not emitted as the final answer.
6. Interrupt and reconnect one request with the same request ID; verify exactly one persisted answer and no duplicate quota charge.
7. Ask a context-dependent follow-up and a correction challenge; verify the previous subject is retained and an obviously wrong year is corrected after source recheck.
8. Query safe operations metrics for model, mode, latency, usage source, cache tokens, estimated cost, and error category.
9. Inspect redacted logs for secrets, prompts, answers, cookies, user identifiers, raw provider errors, and reasoning text.

## Incident order

1. Direct official `/models` probe.
2. Direct minimal official chat probe.
3. Container environment presence and image digest.
4. Backend adapter request contract and stream parser.
5. Application authentication/session/CORS.
6. Reverse proxy and public network path.

Do not jump directly to changing models or keys. Preserve evidence and classify the failing layer first.
