# SW25 Word content acceptance

This explicit browser and render acceptance is separate from `backend/tests/*.test.ts`.
The ordinary suite continues to run `research-word-content-boundaries.test.ts`,
`research-word-export.test.ts`, `research-word-worker.test.ts`,
`research-word-artifacts.integration.test.ts` and `research-word-http.integration.test.ts`.
Do not add a root-runner skip exception for this acceptance.

## Preconditions

- Reserve exclusive use of test MySQL `127.0.0.1:3307/subject_agent_test`,
  frontend `http://127.0.0.1:5190` and API `http://127.0.0.1:8790`.
- Set `DATABASE_URL` to the existing isolated test connection; the test checks the exact URL.
- Create a fresh directory with `mkdtemp`, with prefix `sw25-word-acceptance-`,
  beneath the OS temporary directory. Set `RESEARCH_OBJECT_STORE_DIR` to this path
  in both the API process and the test. The test deletes this directory on completion.
- Use the current API code and no competing Word worker. The test processes its
  own queued jobs and refuses to start when another Word job is queued/running.
- Set `RESEARCH_WORD_LIBREOFFICE_BIN`, `RESEARCH_WORD_PDFINFO_BIN`,
  `RESEARCH_WORD_PDFTOTEXT_BIN`, `RESEARCH_WORD_PDFTOPNG_BIN` and
  `RESEARCH_WORD_FONTMATCH_BIN` to real executables. On Codex desktop use bundled
  LibreOffice, never the installed desktop app.
- Configure `FONTCONFIG_FILE` with actual Noto Sans CJK SC font files and a private
  writable cache. Do not replace `fc-match` with a fixture or bypass the font gate.
- Set `RUN_WORD_CONTENT_ACCEPTANCE=1` and `E2E_BASE_URL=http://127.0.0.1:5190`.
  Chromium must already be installed. No model call or public browser request is allowed.

From the repository root, run:

```sh
node --import tsx --test --test-concurrency=1 backend/tests/acceptance/research-word-content-acceptance.integration.test.ts
```

The default success path renders and publishes two actual immutable revisions,
downloads each through the browser, compares 704 body markers exactly once in the
older revision and checks that the current revision has different content.
It also checks an obsolete v1 queued job fails before rendering, displays the
regeneration message and has no retry button, followed by a fresh v2 export.
It also verifies controlled rejection of a saved 5,001-block manuscript.
Evidence is retained in a printed `sw25-word-evidence-*` temporary directory;
random accounts, business fixtures and the isolated object directory are cleaned.

For a known environment without Noto CJK, explicitly set
`WORD_EXPECT_RENDER_FAILURE=word_render_cjk_font_missing` to test the real failure
and browser feedback. This branch requires zero published artifacts. It is failure
evidence and does not count as successful Word generation/download acceptance.

## Offline Render

With the same explicit render binaries and actual fontconfig, configure
`DATABASE_URL` with the fixed offline fixture URL constructed in the script
(loopback port 1, no database service), then run:

```sh
node --import tsx backend/tests/acceptance/research-word-render.acceptance.ts
```

This entry needs no browser or database slot. It uses only generated synthetic
titles/body, runs the actual three gates, and compares PDF text for 501 paragraphs,
201 numbered items, 201 bullets, independent list starts/restarts, a table, code
and Chinese text. It retains a temporary result JSON, DOCX, PDF and page PNGs.

The 2026-09-17 sanitized results, source fingerprints, font provenance, actual
synthetic PDF, page hashes and selected screenshots are in
`qa/evidence/word-content-20260917/`.

## Boundaries

Saving permits 60,000 characters per chapter and 500,000 overall. Word conversion
separately permits 200 items per list block, 500 blocks per group, at most 10 groups
per chapter, and 5,000 total blocks. Continuation groups do not bypass total
blocks, character, XML, citation, table, ZIP or render limits. Exceeding the total
structure budget returns `word_block_limit_exceeded`, without truncation or a
published artifact. This does not promise Word export for every saveable shape.

`researchManuscripts.revisionById` provides the complete authorized revision body,
but the current UI has no separate body-file export fallback. The runtime export
ledger is metadata only and must not be substituted for manuscript content.

The generator is `ooxml-academic-v2`; the schema remains v1 with optional additive
group/numbering fields. Explicitly pinned old generator settings are rejected.
Old immutable artifacts remain downloadable. The companion store/API/UI change
fails obsolete queued or expired jobs before rendering and asks for a fresh
export; it does not mutate old provenance or retry obsolete generator settings.
New export requests must use the current generator configuration.
