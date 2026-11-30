import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pool } from "../db/client.js";
import { manuscriptContentHash, normalizeManuscriptSections } from "./manuscript-sections.js";
import { parseResearchSourceAsync, ResearchIngestionParseError } from "./research-ingestion-parser.js";
import {
  LocalResearchObjectStore,
  ResearchObjectValidationError,
  type PreparedResearchObject
} from "./research-object-store.js";
import {
  ACADEMIC_WORD_STYLE_TOKENS,
  RESEARCH_WORD_BLOCK_LIMITS,
  generateResearchWordExport,
  RESEARCH_WORD_EQUATION_POLICY,
  RESEARCH_WORD_EXPORT_GENERATOR_VERSION,
  RESEARCH_WORD_EXPORT_SCHEMA_VERSION,
  type ResearchWordBlock,
  type ResearchWordExportInput
} from "./research-word-export.js";
import {
  claimNextWordExportJob,
  claimNextWordImportJob,
  completeWordImportJob,
  failWordJob,
  finalizeReservedWordExport,
  loadWordExportPayload,
  loadWordImportPayload,
  renewWordJobLease,
  reserveWordExportObject,
  type ResearchWordGateResult,
  type ResearchWordJobRow
} from "./research-word-store.js";

const execFile = promisify(execFileCallback);
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
const HASH = /^[0-9a-f]{64}$/;

export interface ResearchWordWorkerConfig {
  libreOfficeBin: string;
  pdfInfoBin: string;
  pdfToTextBin: string;
  pdfToPngBin: string;
  fontMatchBin: string;
  renderTimeoutMs: number;
  maxPages: number;
}

export interface ResearchWordWorkerDependencies {
  claimExport(owner: string, leaseMs: number): Promise<ResearchWordJobRow | null>;
  claimImport(owner: string, leaseMs: number): Promise<ResearchWordJobRow | null>;
  loadExport(jobId: number, owner: string): ReturnType<typeof loadWordExportPayload>;
  loadImport(jobId: number, owner: string): ReturnType<typeof loadWordImportPayload>;
  renew(jobId: number, owner: string, leaseMs: number): Promise<boolean>;
  reserveExport(input: Parameters<typeof reserveWordExportObject>[0]): ReturnType<typeof reserveWordExportObject>;
  finalizeExport(input: Parameters<typeof finalizeReservedWordExport>[0]): ReturnType<typeof finalizeReservedWordExport>;
  completeImport(input: Parameters<typeof completeWordImportJob>[0]): ReturnType<typeof completeWordImportJob>;
  fail(input: Parameters<typeof failWordJob>[0]): ReturnType<typeof failWordJob>;
  readObject(objectKey: string): Promise<Buffer>;
  prepareObject(input: {
    sourcePath: string;
    originalFilename: string;
    declaredMimeType: string;
  }): Promise<PreparedResearchObject>;
  render(input: { bytes: Buffer; expectedTitle: string; workspace: string; config: ResearchWordWorkerConfig }): Promise<ResearchWordGateResult>;
}

function defaultDependencies(objectStore = new LocalResearchObjectStore()): ResearchWordWorkerDependencies {
  return {
    claimExport: claimNextWordExportJob,
    claimImport: claimNextWordImportJob,
    loadExport: loadWordExportPayload,
    loadImport: loadWordImportPayload,
    renew: renewWordJobLease,
    reserveExport: reserveWordExportObject,
    finalizeExport: finalizeReservedWordExport,
    completeImport: completeWordImportJob,
    fail: failWordJob,
    readObject: (objectKey) => objectStore.read(objectKey),
    prepareObject: (input) => objectStore.prepareFile(input),
    render: runResearchWordGates
  };
}

function positiveInteger(value: string | undefined, fallback: number, min: number, max: number, label: string): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(`${label}_INVALID`);
  return parsed;
}

export function loadResearchWordWorkerConfig(environment: NodeJS.ProcessEnv = process.env): ResearchWordWorkerConfig {
  const executable = (value: string | undefined, fallback: string, label: string) => {
    const result = value?.trim() || fallback;
    if (!result || result.includes("\0") || result.length > 1_024) throw new Error(`${label}_INVALID`);
    return result;
  };
  return {
    libreOfficeBin: executable(environment.RESEARCH_WORD_LIBREOFFICE_BIN, "soffice", "WORD_LIBREOFFICE_BIN"),
    pdfInfoBin: executable(environment.RESEARCH_WORD_PDFINFO_BIN, "pdfinfo", "WORD_PDFINFO_BIN"),
    pdfToTextBin: executable(environment.RESEARCH_WORD_PDFTOTEXT_BIN, "pdftotext", "WORD_PDFTOTEXT_BIN"),
    pdfToPngBin: executable(environment.RESEARCH_WORD_PDFTOPNG_BIN, "pdftoppm", "WORD_PDFTOPNG_BIN"),
    fontMatchBin: executable(environment.RESEARCH_WORD_FONTMATCH_BIN, "fc-match", "WORD_FONTMATCH_BIN"),
    renderTimeoutMs: positiveInteger(environment.RESEARCH_WORD_RENDER_TIMEOUT_MS, 120_000, 1_000, 600_000, "WORD_RENDER_TIMEOUT"),
    maxPages: positiveInteger(environment.RESEARCH_WORD_MAX_PAGES, 500, 1, 5_000, "WORD_MAX_PAGES")
  };
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableUuid(namespace: string, id: number, hash: string): string {
  const bytes = createHash("sha256").update(`${namespace}:${id}:${hash}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function runCommand(binary: string, args: string[], timeout: number): Promise<{ stdout: string; stderr: string }> {
  const result = await execFile(binary, args, {
    timeout,
    maxBuffer: 8 * 1_024 * 1_024,
    encoding: "utf8",
    env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }
  });
  return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

function parsePageCount(output: string, maxPages: number): number {
  const match = /^Pages:\s+(\d+)\s*$/mi.exec(output);
  const count = Number(match?.[1]);
  if (!Number.isSafeInteger(count) || count < 1 || count > maxPages) throw new Error("WORD_RENDER_PAGE_COUNT_INVALID");
  return count;
}

function canonicalRenderedText(value: string): string {
  // PDF text extractors may insert line breaks or zero-width separators when a
  // mixed CJK/Latin title wraps.  Those layout artefacts must not make an
  // otherwise intact rendering fail the semantic title gate.
  return value.normalize("NFC").replace(/[\s\u200b\u2060\ufeff]+/gu, "");
}

export function renderedTextContainsExpectedTitle(renderedText: string, expectedTitle: string): boolean {
  const rendered = canonicalRenderedText(renderedText);
  if (!rendered) return false;
  const expected = canonicalRenderedText(expectedTitle);
  return expected ? rendered.includes(expected) : true;
}

async function convertWithLibreOffice(input: {
  source: string;
  outputDirectory: string;
  format: "docx" | "pdf";
  workspace: string;
  config: ResearchWordWorkerConfig;
}): Promise<string> {
  await mkdir(input.outputDirectory, { recursive: true, mode: 0o700 });
  const profileDirectory = await mkdtemp(join(input.workspace, "lo-profile-"));
  await chmod(profileDirectory, 0o700);
  await runCommand(input.config.libreOfficeBin, [
    "--headless", "--nologo", "--nodefault", "--nolockcheck", "--nofirststartwizard",
    `-env:UserInstallation=${pathToFileURL(profileDirectory).href}`,
    "--convert-to", input.format, "--outdir", input.outputDirectory, input.source
  ], input.config.renderTimeoutMs);
  const stem = basename(input.source).replace(/\.[^.]+$/, "");
  const output = join(input.outputDirectory, `${stem}.${input.format}`);
  const bytes = await readFile(output).catch(() => null);
  if (!bytes?.length) throw new Error(`WORD_${input.format.toUpperCase()}_CONVERSION_EMPTY`);
  return output;
}

export async function runResearchWordGates(input: {
  bytes: Buffer;
  expectedTitle: string;
  workspace: string;
  config: ResearchWordWorkerConfig;
}): Promise<ResearchWordGateResult> {
  const sourcePath = join(input.workspace, "source.docx");
  await writeFile(sourcePath, input.bytes, { mode: 0o600 });

  const original = await parseResearchSourceAsync({ bytes: input.bytes, mimeType: DOCX_MIME });
  if (!original.blocks.length || !HASH.test(original.normalizedTextHash)) throw new Error("WORD_PACKAGE_REOPEN_EMPTY");
  const packageHash = sha256(JSON.stringify({
    schemaVersion: 1,
    sha256: sha256(input.bytes),
    normalizedTextHash: original.normalizedTextHash,
    blockCount: original.blocks.length
  }));

  const reopenedPath = await convertWithLibreOffice({
    source: sourcePath,
    outputDirectory: join(input.workspace, "reopened"),
    format: "docx",
    workspace: input.workspace,
    config: input.config
  });
  const reopenedBytes = await readFile(reopenedPath);
  const reopened = await parseResearchSourceAsync({ bytes: reopenedBytes, mimeType: DOCX_MIME });
  if (!reopened.blocks.length || !reopened.normalizedCharCount) throw new Error("WORD_REOPEN_NO_TEXT");
  const reopenHash = sha256(JSON.stringify({
    schemaVersion: 1,
    normalizedTextHash: reopened.normalizedTextHash,
    blockCount: reopened.blocks.length,
    packageSha256: sha256(reopenedBytes)
  }));

  const pdfPath = await convertWithLibreOffice({
    source: reopenedPath,
    outputDirectory: join(input.workspace, "rendered"),
    format: "pdf",
    workspace: input.workspace,
    config: input.config
  });
  const info = await runCommand(input.config.pdfInfoBin, [pdfPath], input.config.renderTimeoutMs);
  const pageCount = parsePageCount(info.stdout, input.config.maxPages);
  const textPath = join(input.workspace, "rendered.txt");
  await runCommand(input.config.pdfToTextBin, ["-enc", "UTF-8", pdfPath, textPath], input.config.renderTimeoutMs);
  const renderedText = (await readFile(textPath, "utf8")).normalize("NFC");
  if (!renderedTextContainsExpectedTitle(renderedText, input.expectedTitle)) {
    throw new Error("WORD_RENDER_TEXT_MISMATCH");
  }
  const pngPrefix = join(input.workspace, "page");
  await runCommand(input.config.pdfToPngBin, ["-png", "-r", "96", pdfPath, pngPrefix], input.config.renderTimeoutMs);
  const pngNames = (await readdir(input.workspace)).filter((name) => /^page-\d+\.png$/.test(name)).sort();
  if (pngNames.length !== pageCount) throw new Error("WORD_RENDER_PAGE_IMAGES_MISSING");
  const pageHashes: string[] = [];
  for (const name of pngNames) {
    const bytes = await readFile(join(input.workspace, name));
    if (bytes.length < 1_024) throw new Error("WORD_RENDER_PAGE_IMAGE_EMPTY");
    pageHashes.push(sha256(bytes));
  }
  const font = await runCommand(input.config.fontMatchBin, ["Noto Sans CJK SC", "-f", "%{family}\n"], input.config.renderTimeoutMs);
  if (!/Noto Sans CJK/i.test(font.stdout)) throw new Error("WORD_RENDER_CJK_FONT_MISSING");
  const renderHash = sha256(JSON.stringify({
    schemaVersion: 1,
    pdfSha256: sha256(await readFile(pdfPath)),
    pageCount,
    pageHashes,
    extractedTextHash: sha256(renderedText),
    cjkFont: font.stdout.trim().slice(0, 200)
  }));
  return {
    package: { status: "passed", resultHash: packageHash },
    reopen: { status: "passed", resultHash: reopenHash },
    render: { status: "passed", resultHash: renderHash, pageCount, warningCount: 0 }
  };
}

function paragraph(text: string): ResearchWordBlock {
  return { kind: "paragraph", runs: [{ kind: "text", text }] };
}

function parsePipeTable(lines: string[], start: number): { block: ResearchWordBlock; next: number } | null {
  const header = lines[start]?.trim();
  const separator = lines[start + 1]?.trim();
  if (!header?.startsWith("|") || !separator || !/^\|?(\s*:?-{3,}:?\s*\|)+\s*$/.test(separator)) return null;
  const cells = (line: string) => line.replace(/^\||\|$/g, "").split("|").map((value) => value.trim());
  const titles = cells(header);
  if (!titles.length || titles.length > 20) return null;
  const base = Math.floor(ACADEMIC_WORD_STYLE_TOKENS.tables.widthDxa / titles.length);
  const columns = titles.map((title, index) => ({
    key: `column_${index + 1}`,
    title: title || `列 ${index + 1}`,
    widthDxa: index === titles.length - 1 ? ACADEMIC_WORD_STYLE_TOKENS.tables.widthDxa - base * index : base,
    align: "left" as const
  }));
  const rows: Array<{ cells: string[] }> = [];
  let cursor = start + 2;
  while (cursor < lines.length && lines[cursor]!.trim().startsWith("|")) {
    const row = cells(lines[cursor]!);
    if (row.length !== titles.length) break;
    rows.push({ cells: row });
    cursor += 1;
  }
  return { block: { kind: "table", columns, rows }, next: cursor };
}

export function manuscriptTextToWordBlocks(content: string): ResearchWordBlock[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ResearchWordBlock[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    if (!lines[cursor]!.trim()) { cursor += 1; continue; }
    const table = parsePipeTable(lines, cursor);
    if (table) { blocks.push(table.block); cursor = table.next; continue; }
    if (/^```/.test(lines[cursor]!.trim())) {
      const language = lines[cursor]!.trim().slice(3).trim();
      const code: string[] = [];
      cursor += 1;
      while (cursor < lines.length && !/^```\s*$/.test(lines[cursor]!.trim())) code.push(lines[cursor++]!);
      if (cursor < lines.length) cursor += 1;
      blocks.push({ kind: "code", code: code.join("\n"), ...(language ? { language } : {}) });
      continue;
    }
    if (/^\$\$/.test(lines[cursor]!.trim())) {
      const equation: string[] = [lines[cursor]!.trim().replace(/^\$\$/, "")];
      while (!equation.at(-1)?.endsWith("$$") && ++cursor < lines.length) equation.push(lines[cursor]!.trim());
      const latex = equation.join("\n").replace(/\$\$$/, "").trim();
      blocks.push({ kind: "equation", latex: latex || "[empty equation]" });
      cursor += 1;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(lines[cursor]!)) {
      const items: Array<{ runs: Array<{ kind: "text"; text: string }> }> = [];
      const pattern = /^\s*[-*+]\s+/;
      while (cursor < lines.length && pattern.test(lines[cursor]!)) {
        items.push({ runs: [{ kind: "text", text: lines[cursor]!.replace(pattern, "") }] });
        cursor += 1;
      }
      for (let offset = 0; offset < items.length; offset += RESEARCH_WORD_BLOCK_LIMITS.listItems) {
        blocks.push({ kind: "bullet_list", items: items.slice(offset, offset + RESEARCH_WORD_BLOCK_LIMITS.listItems) });
      }
      continue;
    }
    const numbered = /^\s*(\d+)([.)])\s+/.exec(lines[cursor]!);
    if (numbered) {
      const start = Number(numbered[1]);
      if (!Number.isSafeInteger(start) || start > RESEARCH_WORD_BLOCK_LIMITS.maxListOrdinal) throw new Error("WORD_NUMBERING_RANGE_EXCEEDED");
      const delimiter = numbered[2] as "." | ")";
      const items: Array<{ runs: Array<{ kind: "text"; text: string }> }> = [];
      while (cursor < lines.length) {
        const marker = /^\s*(\d+)([.)])\s+/.exec(lines[cursor]!);
        if (!marker || Number(marker[1]) !== start + items.length || marker[2] !== delimiter) break;
        if (start + items.length > RESEARCH_WORD_BLOCK_LIMITS.maxListOrdinal) throw new Error("WORD_NUMBERING_RANGE_EXCEEDED");
        items.push({ runs: [{ kind: "text", text: lines[cursor]!.slice(marker[0].length) }] });
        cursor += 1;
      }
      for (let offset = 0; offset < items.length; offset += RESEARCH_WORD_BLOCK_LIMITS.listItems) {
        blocks.push({ kind: "numbered_list", start: start + offset, delimiter,
          ...(offset > 0 ? { continuePrevious: true } : {}),
          items: items.slice(offset, offset + RESEARCH_WORD_BLOCK_LIMITS.listItems) });
      }
      continue;
    }
    const prose: string[] = [];
    while (cursor < lines.length && lines[cursor]!.trim()
      && !/^```|^\$\$|^\s*[-*+]\s+|^\s*\d+[.)]\s+/.test(lines[cursor]!)) {
      if (parsePipeTable(lines, cursor)) break;
      prose.push(lines[cursor]!.trim());
      cursor += 1;
    }
    if (prose.length) blocks.push(paragraph(prose.join("\n")));
  }
  return blocks.length ? blocks : [paragraph("（本章节暂无正文）")];
}

export function buildResearchWordExportInput(payload: Awaited<ReturnType<typeof loadWordExportPayload>>): ResearchWordExportInput {
  let blockCount = 0;
  return {
    revision: {
      projectPublicId: stableUuid("project", payload.job.projectId, payload.job.revisionContentHash),
      manuscriptPublicId: stableUuid("manuscript", payload.job.manuscriptId, payload.job.revisionContentHash),
      revisionPublicId: stableUuid("revision", payload.job.revisionId, payload.job.revisionContentHash),
      revisionNumber: payload.revision.revisionNo,
      revisionContentHash: payload.job.revisionContentHash,
      title: payload.manuscript.title,
      sections: payload.sections.map((section, sortOrder) => {
        const blocks = manuscriptTextToWordBlocks(section.content);
        blockCount += blocks.length;
        if (blockCount > RESEARCH_WORD_BLOCK_LIMITS.totalBlocks) throw new Error("WORD_BLOCK_LIMIT_EXCEEDED");
        const continuationGroups: ResearchWordBlock[][] = [];
        for (let offset = RESEARCH_WORD_BLOCK_LIMITS.groupBlocks; offset < blocks.length; offset += RESEARCH_WORD_BLOCK_LIMITS.groupBlocks) {
          continuationGroups.push(blocks.slice(offset, offset + RESEARCH_WORD_BLOCK_LIMITS.groupBlocks));
        }
        return {
          sectionKey: section.sectionKey,
          heading: section.heading,
          level: Math.max(1, Math.min(3, section.level)),
          sortOrder,
          blocks: blocks.slice(0, RESEARCH_WORD_BLOCK_LIMITS.groupBlocks),
          ...(continuationGroups.length ? { continuationGroups } : {})
        };
      })
    },
    references: [],
    provenance: { pipelineVersion: payload.job.toolchainVersion, sourceSnapshotHashes: [] }
  };
}

export function parsedWordToProposal(input: {
  filename: string;
  parsed: Awaited<ReturnType<typeof parseResearchSourceAsync>>;
}) {
  const proposed: Array<{ sectionKey: string; heading: string; level: number; content: string }> = [];
  let current: { sectionKey: string; heading: string; level: number; content: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    proposed.push({ ...current, content: current.content.join("\n\n").trim() });
  };
  for (const block of input.parsed.blocks) {
    if (block.kind === "heading") {
      flush();
      current = {
        sectionKey: `word_${sha256(`${block.ordinal}:${block.text}`).slice(0, 24)}`,
        heading: block.text.trim().slice(0, 255) || "未命名章节",
        level: Math.max(1, Math.min(6, block.headingLevel ?? 1)),
        content: []
      };
    } else {
      current ??= {
        sectionKey: `word_${sha256(`preamble:${input.parsed.normalizedTextHash}`).slice(0, 24)}`,
        heading: "导入内容",
        level: 1,
        content: []
      };
      if (block.text.trim()) current.content.push(block.text.trim());
    }
  }
  flush();
  if (!proposed.length) throw new Error("WORD_IMPORT_NO_SECTIONS");
  const sections = normalizeManuscriptSections(proposed);
  return {
    title: `${input.filename.replace(/\.docx$/i, "")}（Word 导入提案）`.slice(0, 255),
    summary: `从 ${input.filename} 安全解析，共 ${sections.length} 个章节；接受前请逐项审阅差异。`,
    sections,
    contentHash: manuscriptContentHash(sections)
  };
}

function failure(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof ResearchIngestionParseError || error instanceof ResearchObjectValidationError) {
    return { code: `word_${error.category}`.slice(0, 80), retryable: false };
  }
  const value = error as NodeJS.ErrnoException;
  const message = String(value?.message ?? error ?? "").toUpperCase();
  if (message.includes("LEASE") || message.includes("STALE")) return { code: "word_lease_lost", retryable: false };
  if (message.includes("TIMEOUT") || (value as NodeJS.ErrnoException & { killed?: boolean })?.killed
    || ["EIO", "ETIMEDOUT", "ECONNRESET"].includes(value?.code ?? "")) {
    return { code: "word_toolchain_unavailable", retryable: true };
  }
  if (message.startsWith("WORD_")) return { code: message.toLowerCase().slice(0, 80), retryable: false };
  return { code: "word_internal_error", retryable: true };
}

async function withLease(input: {
  job: ResearchWordJobRow;
  owner: string;
  leaseMs: number;
  renew: ResearchWordWorkerDependencies["renew"];
  execute(): Promise<"completed">;
}): Promise<"completed"> {
  let lost = false;
  const interval = setInterval(() => {
    input.renew(input.job.id, input.owner, input.leaseMs).then((renewed) => { if (!renewed) lost = true; }).catch(() => { lost = true; });
  }, Math.max(1_000, Math.floor(input.leaseMs / 3)));
  interval.unref();
  try {
    const result = await input.execute();
    if (lost) throw new Error("WORD_LEASE_LOST");
    return result;
  } finally {
    clearInterval(interval);
  }
}

export async function runOneResearchWordJob(input: {
  owner: string;
  leaseMs?: number;
  config?: ResearchWordWorkerConfig;
  dependencies?: ResearchWordWorkerDependencies;
  objectStore?: LocalResearchObjectStore;
  preferImport?: boolean;
}): Promise<"idle" | "completed" | "failed" | "lease_lost"> {
  const leaseMs = input.leaseMs ?? 180_000;
  const config = input.config ?? loadResearchWordWorkerConfig();
  const dependencies = input.dependencies ?? defaultDependencies(input.objectStore);
  const claimers = input.preferImport
    ? [dependencies.claimImport, dependencies.claimExport]
    : [dependencies.claimExport, dependencies.claimImport];
  let job: ResearchWordJobRow | null = null;
  for (const claim of claimers) {
    job = await claim(input.owner, leaseMs);
    if (job) break;
  }
  if (!job) return "idle";
  const workspace = await mkdtemp(join(tmpdir(), "subject-agent-word-worker-"));
  await chmod(workspace, 0o700);
  try {
    return await withLease({
      job,
      owner: input.owner,
      leaseMs,
      renew: dependencies.renew,
      execute: async () => {
        if (job!.direction === "export") {
          const payload = await dependencies.loadExport(job!.id, input.owner);
          const exported = generateResearchWordExport(buildResearchWordExportInput(payload));
          if (exported.manifest.generatorVersion !== RESEARCH_WORD_EXPORT_GENERATOR_VERSION
            || exported.manifest.schemaVersion !== RESEARCH_WORD_EXPORT_SCHEMA_VERSION
            || exported.manifest.styleTokenVersion !== ACADEMIC_WORD_STYLE_TOKENS.version
            || exported.manifest.equationPolicy !== RESEARCH_WORD_EQUATION_POLICY) {
            throw new Error("WORD_MANIFEST_VERSION_MISMATCH");
          }
          const gates = await dependencies.render({
            bytes: exported.bytes, expectedTitle: payload.manuscript.title, workspace, config
          });
          const outputPath = join(workspace, exported.filename);
          await writeFile(outputPath, exported.bytes, { mode: 0o600 });
          const prepared = await dependencies.prepareObject({
            sourcePath: outputPath, originalFilename: exported.filename, declaredMimeType: exported.mediaType
          });
          const reservation = await dependencies.reserveExport({
            jobId: job!.id,
            owner: input.owner,
            expectedVersion: job!.version,
            stored: { ...prepared, created: false },
            manifest: {
              semanticContentHash: exported.manifest.semanticContentHash,
              packageSha256: exported.manifest.packageSha256,
              generatorVersion: exported.manifest.generatorVersion,
              styleTokenVersion: exported.manifest.styleTokenVersion,
              schemaVersion: exported.manifest.schemaVersion,
              equationPolicy: exported.manifest.equationPolicy
            },
            gates
          });
          await prepared.publish();
          await dependencies.finalizeExport({
            jobId: job!.id,
            owner: input.owner,
            expectedVersion: job!.version,
            versionId: reservation.id
          });
        } else {
          const payload = await dependencies.loadImport(job!.id, input.owner);
          const bytes = await dependencies.readObject(payload.object.objectKey);
          if (bytes.length !== payload.object.byteSize || sha256(bytes) !== payload.object.sha256) {
            throw new Error("WORD_IMPORT_OBJECT_MISMATCH");
          }
          const gates = await dependencies.render({
            bytes, expectedTitle: "", workspace, config
          }).catch(async (error) => {
            // 第三方 DOCX 不一定在首页完整复述文件名；仍要求正文、页数、PNG 和字体全部通过，
            // 仅关闭导入侧的 title 字面匹配，不降低包/重开/渲染三道门本身。
            if ((error as Error)?.message !== "WORD_RENDER_TEXT_MISMATCH") throw error;
            return runResearchWordGates({ bytes, expectedTitle: "", workspace, config });
          });
          const parsed = await parseResearchSourceAsync({ bytes, mimeType: DOCX_MIME });
          const proposal = parsedWordToProposal({ filename: payload.object.filename, parsed });
          await dependencies.completeImport({
            jobId: job!.id, owner: input.owner, expectedVersion: job!.version, proposal, gates
          });
        }
        return "completed";
      }
    });
  } catch (error) {
    const classified = failure(error);
    if (classified.code === "word_lease_lost") return "lease_lost";
    const outcome = await dependencies.fail({
      jobId: job.id, owner: input.owner, errorCode: classified.code, retryable: classified.retryable
    });
    return outcome === "lease_lost" ? "lease_lost" : "failed";
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export interface ResearchWordWorkerHeartbeat {
  schemaVersion: 1;
  owner: string;
  pid: number;
  status: "starting" | "idle" | "working" | "stopping" | "error";
  lastResult?: string;
  updatedAt: string;
}

export async function writeResearchWordHeartbeat(path: string, value: ResearchWordWorkerHeartbeat): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, destination);
}

export async function runResearchWordWorker(options: {
  signal?: AbortSignal;
  owner?: string;
  pollMs?: number;
  leaseMs?: number;
  heartbeatPath?: string;
  dependencies?: ResearchWordWorkerDependencies;
  config?: ResearchWordWorkerConfig;
} = {}): Promise<void> {
  const owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const pollMs = options.pollMs ?? positiveInteger(process.env.RESEARCH_WORD_POLL_MS, 1_000, 100, 60_000, "WORD_POLL_MS");
  const leaseMs = options.leaseMs ?? positiveInteger(process.env.RESEARCH_WORD_LEASE_MS, 180_000, 10_000, 600_000, "WORD_LEASE_MS");
  const heartbeatPath = options.heartbeatPath ?? process.env.RESEARCH_WORD_HEARTBEAT_FILE ?? "/tmp/research-word-worker-heartbeat.json";
  const heartbeat = (status: ResearchWordWorkerHeartbeat["status"], lastResult?: string) => writeResearchWordHeartbeat(heartbeatPath, {
    schemaVersion: 1, owner, pid: process.pid, status, ...(lastResult ? { lastResult } : {}), updatedAt: new Date().toISOString()
  });
  let preferImport = false;
  await heartbeat("starting");
  while (!options.signal?.aborted) {
    try {
      const result = await runOneResearchWordJob({
        owner, leaseMs, dependencies: options.dependencies, config: options.config, preferImport
      });
      preferImport = !preferImport;
      await heartbeat(result === "idle" ? "idle" : "working", result);
      if (result === "idle") {
        await new Promise<void>((resolvePromise) => {
          const timeout = setTimeout(resolvePromise, pollMs);
          options.signal?.addEventListener("abort", () => { clearTimeout(timeout); resolvePromise(); }, { once: true });
        });
      }
    } catch {
      await heartbeat("error", "worker_error");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, pollMs));
    }
  }
  await heartbeat("stopping");
}

async function main(): Promise<void> {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try {
    await runResearchWordWorker({ signal: controller.signal });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("research word worker failed");
    process.exitCode = 1;
  });
}
