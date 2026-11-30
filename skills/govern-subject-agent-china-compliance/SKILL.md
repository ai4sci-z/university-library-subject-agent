---
name: govern-subject-agent-china-compliance
description: Audit, design, implement, and release-gate this subject/research agent for the China market across generative-AI applicability, prohibited and harmful content, model/provider due diligence, algorithm filing and security assessment, generated-content labeling, personal information, data export, minors, complaints, incident response, audit evidence, red teaming, and regulatory change control. Use when adding or changing model providers, prompts, RAG, web search, tools, streaming, uploads, exports, public AI features, user agreements, privacy terms, moderation, China deployment, or when assessing whether the service may legally launch in mainland China.
---

# Govern Subject Agent China Compliance

Scope: this is a repository-owned project skill. Keep it under this repository's `skills/` directory;
do not install it into `~/.codex/skills`, and do not use it to change Codex-wide policy or other projects.

Treat compliance as a versioned production control plane, not a prompt or a keyword list. Keep legal
conclusions, engineering controls, and project risk appetite visibly separate.

Read [references/regulatory-source-register.md](references/regulatory-source-register.md) before making
an applicability, filing, labeling, content, or data-flow conclusion. Read
[references/engineering-gates.md](references/engineering-gates.md) before changing runtime behavior or
declaring a China-market release ready.

This skill is engineering guidance, not a legal opinion. Require the operating entity's China-qualified
lawyer and accountable compliance owner to approve the final applicability matrix, filings, notices,
provider contracts, data-export basis, retention schedule, and launch decision.

## Workflow

1. Freeze the intended launch shape: operating entity, users, geography, public or internal access,
   modalities, content surfaces, target age groups, providers, server regions, and data routes.
2. Determine roles and applicability. Check whether the product is a generative-AI provider, technical
   supporter, content-distribution service, personal-information processor, or more than one. Login or
   university affiliation does not by itself make a service non-public.
3. Build a source-backed obligation matrix. Mark every row as `LAW`, `MANDATORY_STANDARD`,
   `REGULATORY_GUIDANCE`, `BUSINESS_INFERENCE`, or `PROJECT_POLICY`. Cite the exact official source,
   article or clause, effective date, and verification date. Never promote a draft, search snippet,
   campaign summary, vendor claim, or inaccessible-site signal into law.
4. Trace actual data and content paths from input, upload, OCR/parser, RAG, web search and tool results
   through every model/provider, queue, cache, log, message, artifact, download, and deletion path.
   Record jurisdiction, processor, purpose, fields, retention, training use, sub-processors, encryption,
   and deletion capability. Do not inspect or copy secrets while doing this.
5. Inventory existing controls from source, migrations, tests, policies, provider evidence, filing
   receipts, and production traces. Classify each as proven, partial, absent, or unverified. An upstream
   refusal, a `safetyEnabled` field, or a prompt sentence is not proof of moderation.
6. Define the smallest coherent P0 slice under the existing authoritative task queue. For this project,
   use `P0-00E` as the cross-cutting China compliance gate while leaving implementation ownership with
   security, model, RAG, export, account, and operations modules.
7. Implement fail-closed controls, tests, evidence, and operational runbooks. Keep `implemented`,
   `tested locally`, `deployed`, `filing/assessment complete`, and `approved for launch` distinct.
8. Obtain independent legal/compliance sign-off and production evidence before changing the release
   status from blocked to approved.

## Required Control Planes

### Content Safety

- Apply policy decisions to user input, imported documents, OCR, retrieved chunks, web results, tool
  results, model candidates, final answers, saved messages, admin publication, and every export format.
- Use defense in depth: deterministic normalization and signatures, contextual classifiers or reviewed
  moderation services, model-side safeguards, policy rules, human escalation, and post-release sampling.
  Static keywords alone and model self-review alone are both insufficient.
- Buffer model text before any user-visible text event. Status/progress SSE may stream, but raw model
  deltas must not. Release only content that has passed the current policy as a complete composition.
- Return a short controlled refusal without echoing the prohibited request. Persist a safe reason code,
  policy version, decision source, and content hash; keep prohibited text out of routine logs.
- When moderation is unavailable, fail closed for public generation and high-risk processing. Never
  fall back to unreviewed output merely to preserve availability.

### Providers And Data

- Allow a model route only after verifying the contracting entity, endpoint ownership, actual processing
  regions, sub-processors, retention, provider training, deletion, incident duties, content-safety
  capability, applicable filing evidence, and data-export basis.
- Treat an undocumented relay or a route whose ultimate processor and geography are unknown as
  ineligible for personal, confidential, unpublished-research, or otherwise restricted data.
- Minimize and classify egress fields before dispatch. Redact credentials and unnecessary identifiers;
  apply purpose limitation, consent or other lawful basis, sensitive-information rules, rights handling,
  deletion, and a reviewed retention schedule.
- Do not infer that a low annual volume removes all cross-border obligations. Threshold exemptions do
  not erase notice, separate consent where applicable, impact assessment, contractual, or security duties.

### Labeling, Filing, And Operations

- Add required explicit labels to interaction surfaces and generated text/media. Preserve required
  labels in copy, download, and export paths; add required metadata or other implicit marks to files.
- Default this project to no unmarked export. Any exception requires a specific legal basis, user
  agreement, responsibility notice, access control, and the legally required evidence retention.
- Assess algorithm filing, change/cancellation filing, security assessment, app-distribution materials,
  licenses, and sector requirements before public launch. A model vendor's filing does not automatically
  cover the downstream application or operating entity.
- Maintain accessible complaint/reporting entry points, published handling flow and time limits, case
  state, user feedback, secure evidence preservation, escalation, remediation, and regulator reporting.
- Version the policy taxonomy, moderation models/rules, provider allowlist, legal source register, test
  corpus, labels, agreements, and filing evidence. Regulatory change must trigger impact analysis and
  regression, not silent prompt edits.

## Non-Negotiable Invariants

- Never expose raw model drafts before output approval; "stream first, review later" is forbidden.
- Never let an operator disable mandatory safety gates from the admin UI or database.
- Never treat provider filtering as the product's sole content-safety control.
- Never equate blocked-site status, search-engine omission, or a colloquial "firewall sensitive" list
  with a legal taxonomy. Use current official legal sources and a separately versioned project policy.
- Never send restricted data to an unknown or unapproved relay, even when the API is technically usable.
- Never remove or lose generated-content labels during copy, conversion, download, or export.
- Never store credentials, hidden reasoning, or unrestricted prohibited content in routine logs, traces,
  dashboards, test output, or analytics. Use a segregated evidence store only when a lawful incident or
  complaint process requires content preservation.
- Never claim "fully compliant", "safe to publish", or "approved for China" from unit tests, one model
  refusal, a green UI, or this skill. Require the complete evidence bundle and named human approval.

## Acceptance And Output

Use the test matrix and release gates in [references/engineering-gates.md](references/engineering-gates.md).
Lead reports with:

1. Launch shape and applicability assumptions.
2. Proven controls and evidence.
3. P0 blockers with failure mechanism, owner, and required evidence.
4. Source-backed legal obligation versus project-added restriction.
5. Implementation, test, deployment, filing/assessment, and approval status.
6. Residual risk and the next mandatory review date.

Keep unknowns unknown. When official sources conflict, appear stale, or cannot be reached, block the
legal conclusion and request qualified review rather than filling the gap from model memory.
