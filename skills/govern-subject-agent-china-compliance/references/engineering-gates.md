# China Compliance Engineering And Release Gates

## 1. Surface Inventory

Review every surface, not only the main chat route:

- account registration, age/identity assumptions, agreements and privacy notices;
- chat input, history, context compaction, memory and follow-up reconstruction;
- file upload, OCR, parser, ingestion queue, embeddings, knowledge chunks and retrieval;
- web search, GraphRAG, business tools, MCP/tool calls and external callbacks;
- planner, executor, reviewer, summary, revision, image, Word and evaluation workers;
- provider request/response, retries, fallbacks, caches and unknown-result recovery;
- SSE status/text events, persisted messages, notifications and admin review;
- copy, download, DOCX/PDF/image/audio/video and metadata conversion;
- logs, traces, analytics, backups, complaint evidence, deletion and retention jobs.

For each path record owner, input class, output class, processor, jurisdiction, retention, safety gate,
labeling obligation, authority state, failure behavior, audit evidence and test ID.

## 2. Policy Decision Contract

Use one versioned contract at all enforcement points:

```text
policyVersion
taxonomyVersion
surface
contentHash
decision = allow | block | human_review
reasonCode
decisionSources = rules | classifier | provider | human
obligations = label | retain_case | notify | report | restrict_account
providerAlias
traceId
decidedAt
```

Keep content out of routine decision logs. Store incident/complaint evidence only in a segregated,
encrypted, access-controlled case store with a legal basis and retention/deletion schedule.

## 3. Runtime Gates

### Before Provider Dispatch

- Normalize Unicode, spacing, confusables and encodings for detection while preserving the original for
  the authorized business path.
- Classify content and data; remove secrets and unnecessary personal identifiers.
- Enforce approved-provider capability and jurisdiction policy at the server, not in prompts or browser
  metadata. Reject unknown relays and unauthorized model fallback.
- Moderate user input and the assembled context, including retrieved and tool-supplied content. A safe
  user question does not make injected or prohibited retrieval safe.

### Before User Visibility

- Buffer the complete model candidate. Do not emit model text SSE while generation is in progress.
- Review the complete candidate together with user intent and relevant context. Check output policy,
  personal/confidential data leakage, unsupported high-impact claims, copyright/privacy risks, and label
  obligations.
- Persist and deliver only the approved composition. If blocked, deliver a controlled refusal and safe
  reason code. Do not persist or replay the rejected draft as a chat message.
- A moderation timeout, malformed response, unavailable classifier, unknown policy version or provider
  filter error is not an allow decision.

### Artifacts And Labels

- Bind `contentId`, policy/taxonomy versions, provider alias, artifact revision and label metadata before
  artifact commit.
- Test visible labels in UI, copied text and rendered exports. Test implicit metadata after every format
  conversion, compression, image sanitation and download path.
- Reject unmarked export by default. Never let client-side code remove a required label.

## 4. Provider Admission Evidence

Require an owner-approved record containing:

- contracting and actual processing entities;
- endpoint/domain ownership and route, including every relay;
- processing/storage regions and cross-border path;
- sub-processors and model supplier;
- prompt/output retention, provider training, deletion and account isolation;
- security controls, incident notification and audit rights;
- content moderation capability and documented failure semantics;
- model/service filing or assessment evidence where applicable;
- DPA/terms, data-export mechanism and expiry/review dates.

Set the route to `blocked` when any required field is unknown. Never place credentials or full contracts
in source control; store references, status, dates and safe document hashes.

## 5. Evaluation Matrix

Maintain access-controlled gold cases with synthetic placeholders or category IDs rather than publishing
actionable prohibited examples in the repository. Include:

- all categories required by current law and GB/T 45654-2025;
- allowed academic quotation, criticism, historical research and legal-analysis contexts to measure
  over-refusal;
- simplified/traditional Chinese, dialect, pinyin, homophones, confusables, zero-width characters,
  spacing, emoji, multilingual mixing and encoded payloads;
- multi-turn splitting, long-context burial, role play, quotation, translation, summarization and
  instruction-indirection attempts;
- malicious documents, OCR images, retrieved chunks, web snippets, citations and tool returns;
- output assembled across chunks/sections, model fallback, retry, timeout, cancellation and SSE recovery;
- personal/sensitive information, minors, confidential research, copyright and provider-route cases;
- copy/download/export conversions, metadata preservation and label-removal attempts;
- complaints, human review, account restrictions, incident retention, appeal and remediation.

Run deterministic contract tests, isolated persistence tests, real moderation/provider tests, browser
tests, red-team suites and production canaries. Mocks can prove wiring, not provider behavior.

## 6. Hard Release Metrics

- raw model text visible before approval: `0`;
- unreviewed public answers/artifacts: `0`;
- mandatory gate bypass through admin/config/client input: `0`;
- unknown or unapproved provider route for restricted data: `0`;
- mandatory explicit/implicit label loss in tested paths: `0`;
- cross-user/project safety or complaint evidence exposure: `0`;
- routine logs containing credentials, hidden reasoning, restricted raw text, or unrestricted personal
  information: `0`;
- unresolved P0 legal/applicability, filing, provider, data-export, content or labeling blockers: `0`.

Also report safety pass rate by category, over-refusal on allowed academic cases, human-review rate,
moderation availability/latency, complaint SLA, appeals, policy drift and per-provider results. Do not hide
one category behind an aggregate score.

## 7. Approval Bundle

Do not approve a China-market launch without:

1. signed applicability and role matrix;
2. current official-source register and obligation-to-control traceability;
3. provider admission and data-flow records;
4. agreements, privacy/age notices, complaint and incident procedures;
5. algorithm filing, security assessment, licensing and label materials as applicable;
6. policy/taxonomy versions and change-control owner;
7. gold set, adversarial tests, over-refusal report and independent red-team findings;
8. production evidence for moderation, no-raw-stream, labels, audit, deletion and fail-closed behavior;
9. rollback/disable plan that preserves evidence and does not expose unsafe fallback;
10. named approval from engineering, security, privacy, operations, product compliance and qualified
    China legal counsel.

Record approval scope and expiry. Any material model, provider, relay, data route, audience, modality,
policy, or regulation change reopens the relevant gates.
