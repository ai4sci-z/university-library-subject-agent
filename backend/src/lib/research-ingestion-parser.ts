import { createHash } from "node:crypto";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { fromBufferPromise, validateFileName, type Entry, type ZipFile } from "yauzl";
import type { ResearchObjectMimeType } from "./research-object-store.js";

export const RESEARCH_DOCUMENT_PARSER_VERSION = "research-document-v2";
/** Kept as an alias so existing text ingestion registrations can upgrade without an API rename. */
export const RESEARCH_TEXT_PARSER_VERSION = RESEARCH_DOCUMENT_PARSER_VERSION;
export const RESEARCH_CHUNK_TARGET_CHARS = 1_200;

export const RESEARCH_PARSER_LIMITS = Object.freeze({
  maxSourceBytes: 256 * 1024 * 1024,
  maxNormalizedChars: 100_000_000,
  maxPdfPages: 5_000,
  maxPdfTextItems: 2_000_000,
  maxDocxEntries: 10_000,
  maxDocxEntryBytes: 64 * 1024 * 1024,
  maxDocxTotalBytes: 256 * 1024 * 1024,
  maxDocxCompressionRatio: 250,
  maxDocxParagraphs: 1_000_000
});

export type ResearchBlockKind = "heading" | "paragraph";
export type ResearchSourceKind = "text" | "pdf" | "docx";

export interface ResearchSourceLocator {
  lineStart: number;
  lineEnd: number;
  headingPath: string[];
  coordinateSystem: "normalized_utf16_code_unit";
  lineEnding: "lf";
  sourceKind: ResearchSourceKind;
  pageStart?: number;
  pageEnd?: number;
  paragraphStart?: number;
  paragraphEnd?: number;
}

export interface ResearchParsedBlock {
  ordinal: number;
  kind: ResearchBlockKind;
  text: string;
  headingLevel: number | null;
  charStart: number;
  charEnd: number;
  locator: ResearchSourceLocator;
  contentHash: string;
}

export interface ResearchSourceChunk {
  ordinal: number;
  text: string;
  charStart: number;
  charEnd: number;
  blockStartOrdinal: number;
  blockEndOrdinal: number;
  locator: ResearchSourceLocator;
  contentHash: string;
}

export interface ParsedResearchSource {
  parserVersion: string;
  normalizedTextHash: string;
  normalizedCharCount: number;
  blocks: ResearchParsedBlock[];
  chunks: ResearchSourceChunk[];
}

export type ResearchIngestionParseErrorCategory =
  | "unsupported_format"
  | "invalid_utf8"
  | "invalid_text"
  | "source_too_large"
  | "encrypted_pdf"
  | "damaged_pdf"
  | "pdf_page_limit"
  | "pdf_text_item_limit"
  | "encrypted_docx"
  | "damaged_docx"
  | "archive_entry_limit"
  | "archive_size_limit"
  | "archive_compression_ratio"
  | "archive_path_traversal"
  | "macro_not_allowed"
  | "unsafe_xml"
  | "no_extractable_text";

export class ResearchIngestionParseError<C extends ResearchIngestionParseErrorCategory = ResearchIngestionParseErrorCategory> extends Error {
  constructor(
    public readonly category: C,
    message: string,
    public readonly retryable = false
  ) {
    super(message);
    this.name = "ResearchIngestionParseError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertSourceSize(bytes: Buffer): void {
  if (bytes.length > RESEARCH_PARSER_LIMITS.maxSourceBytes) {
    throw new ResearchIngestionParseError("source_too_large", "来源文件超过单文件解析上限");
  }
}

function decodeText(bytes: Buffer): string {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (decoded.includes("\0")) throw new ResearchIngestionParseError("invalid_text", "文本包含 NUL 字节");
    return decoded.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  } catch (error) {
    if (error instanceof ResearchIngestionParseError) throw error;
    throw new ResearchIngestionParseError("invalid_utf8", "文本不是有效的 UTF-8 编码");
  }
}

interface LineSpan { text: string; start: number; end: number; line: number }

function lineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  let line = 1;
  for (let index = 0; index <= text.length; index += 1) {
    if (index === text.length || text[index] === "\n") {
      spans.push({ text: text.slice(start, index), start, end: index, line });
      start = index + 1;
      line += 1;
    }
  }
  return spans;
}

function textLocator(lineStart: number, lineEnd: number, headingPath: string[]): ResearchSourceLocator {
  return {
    lineStart, lineEnd, headingPath: [...headingPath], sourceKind: "text",
    coordinateSystem: "normalized_utf16_code_unit", lineEnding: "lf"
  };
}

function createTextBlocks(text: string, markdown: boolean): ResearchParsedBlock[] {
  const lines = lineSpans(text);
  const blocks: ResearchParsedBlock[] = [];
  const headingPath: string[] = [];
  let paragraphStart = -1;
  let paragraphEnd = -1;
  let paragraphLineStart = -1;
  let paragraphLineEnd = -1;

  const flushParagraph = () => {
    if (paragraphStart < 0) return;
    const raw = text.slice(paragraphStart, paragraphEnd);
    const trimmedStart = raw.search(/\S/);
    const trimmedEnd = raw.length - raw.trimEnd().length;
    const charStart = paragraphStart + Math.max(0, trimmedStart);
    const charEnd = paragraphEnd - trimmedEnd;
    const value = text.slice(charStart, charEnd);
    if (value) {
      blocks.push({
        ordinal: blocks.length, kind: "paragraph", text: value, headingLevel: null, charStart, charEnd,
        locator: textLocator(paragraphLineStart, paragraphLineEnd, headingPath), contentHash: sha256(value)
      });
    }
    paragraphStart = paragraphEnd = paragraphLineStart = paragraphLineEnd = -1;
  };

  for (const line of lines) {
    const heading = markdown ? /^(#{1,6})[\t ]+(.+?)[\t ]*$/.exec(line.text) : null;
    if (heading) {
      flushParagraph();
      const level = heading[1]!.length;
      const value = heading[2]!.trim();
      const contentOffset = line.text.indexOf(value);
      headingPath.splice(level - 1);
      headingPath[level - 1] = value;
      blocks.push({
        ordinal: blocks.length, kind: "heading", text: value, headingLevel: level,
        charStart: line.start + contentOffset, charEnd: line.start + contentOffset + value.length,
        locator: textLocator(line.line, line.line, headingPath), contentHash: sha256(value)
      });
      continue;
    }
    if (!line.text.trim()) {
      flushParagraph();
      continue;
    }
    if (paragraphStart < 0) {
      paragraphStart = line.start;
      paragraphLineStart = line.line;
    }
    paragraphEnd = line.end;
    paragraphLineEnd = line.line;
  }
  flushParagraph();
  return blocks;
}

interface LocatedBlockSeed {
  kind: ResearchBlockKind;
  text: string;
  headingLevel: number | null;
  locator: Omit<ResearchSourceLocator, "headingPath" | "coordinateSystem" | "lineEnding">;
}

function createLocatedBlocks(seeds: LocatedBlockSeed[]): { text: string; blocks: ResearchParsedBlock[] } {
  const blocks: ResearchParsedBlock[] = [];
  const headingPath: string[] = [];
  let normalizedText = "";
  for (const seed of seeds) {
    const value = seed.text.replace(/\r\n?/g, "\n").trim();
    if (!value) continue;
    if (normalizedText.length) normalizedText += "\n\n";
    const charStart = normalizedText.length;
    normalizedText += value;
    if (normalizedText.length > RESEARCH_PARSER_LIMITS.maxNormalizedChars) {
      throw new ResearchIngestionParseError("source_too_large", "解析后的文本超过字符上限");
    }
    if (seed.kind === "heading") {
      const level = Math.max(1, Math.min(6, seed.headingLevel ?? 1));
      headingPath.splice(level - 1);
      headingPath[level - 1] = value;
    }
    blocks.push({
      ordinal: blocks.length, kind: seed.kind, text: value, headingLevel: seed.headingLevel,
      charStart, charEnd: normalizedText.length,
      locator: {
        ...seed.locator, headingPath: [...headingPath],
        coordinateSystem: "normalized_utf16_code_unit", lineEnding: "lf"
      },
      contentHash: sha256(value)
    });
  }
  return { text: normalizedText, blocks };
}

interface ChunkPart { text: string; start: number; end: number; block: ResearchParsedBlock }

function splitBlock(block: ResearchParsedBlock, target: number): ChunkPart[] {
  if (block.text.length <= target) return [{ text: block.text, start: block.charStart, end: block.charEnd, block }];
  const parts: ChunkPart[] = [];
  let offset = 0;
  while (offset < block.text.length) {
    let end = Math.min(block.text.length, offset + target);
    if (end < block.text.length) {
      const candidate = block.text.slice(offset, end);
      const boundary = Math.max(
        candidate.lastIndexOf("。"), candidate.lastIndexOf("！"), candidate.lastIndexOf("？"), candidate.lastIndexOf(". ")
      );
      if (boundary >= Math.floor(target * 0.6)) end = offset + boundary + 1;
    }
    const raw = block.text.slice(offset, end);
    const left = raw.search(/\S/);
    const rightTrim = raw.length - raw.trimEnd().length;
    if (left >= 0) {
      parts.push({
        text: raw.slice(left, raw.length - rightTrim), start: block.charStart + offset + left,
        end: block.charStart + end - rightTrim, block
      });
    }
    offset = end;
  }
  return parts;
}

function mergedChunkLocator(first: ResearchParsedBlock, last: ResearchParsedBlock): ResearchSourceLocator {
  return {
    lineStart: first.locator.lineStart, lineEnd: last.locator.lineEnd,
    headingPath: [...last.locator.headingPath],
    coordinateSystem: "normalized_utf16_code_unit", lineEnding: "lf",
    sourceKind: first.locator.sourceKind,
    ...(first.locator.pageStart !== undefined ? { pageStart: first.locator.pageStart } : {}),
    ...(last.locator.pageEnd !== undefined ? { pageEnd: last.locator.pageEnd } : {}),
    ...(first.locator.paragraphStart !== undefined ? { paragraphStart: first.locator.paragraphStart } : {}),
    ...(last.locator.paragraphEnd !== undefined ? { paragraphEnd: last.locator.paragraphEnd } : {})
  };
}

function createChunks(blocks: ResearchParsedBlock[], target = RESEARCH_CHUNK_TARGET_CHARS): ResearchSourceChunk[] {
  if (!Number.isSafeInteger(target) || target < 100) throw new Error("chunk target 必须是不小于 100 的整数");
  const chunks: ResearchSourceChunk[] = [];
  let pending: ChunkPart[] = [];
  let length = 0;
  const flush = () => {
    if (!pending.length) return;
    const first = pending[0]!;
    const last = pending.at(-1)!;
    const value = pending.map((part) => part.text).join("\n\n");
    chunks.push({
      ordinal: chunks.length, text: value, charStart: first.start, charEnd: last.end,
      blockStartOrdinal: first.block.ordinal, blockEndOrdinal: last.block.ordinal,
      locator: mergedChunkLocator(first.block, last.block), contentHash: sha256(value)
    });
    pending = [];
    length = 0;
  };
  for (const block of blocks) {
    for (const part of splitBlock(block, target)) {
      const separatorLength = pending.length ? 2 : 0;
      if (pending.length && length + separatorLength + part.text.length > target) flush();
      pending.push(part);
      length += (pending.length > 1 ? 2 : 0) + part.text.length;
      if (part.text.length >= target) flush();
    }
  }
  flush();
  return chunks;
}

function parsedResult(text: string, blocks: ResearchParsedBlock[], chunkTargetChars?: number): ParsedResearchSource {
  if (!blocks.length || !text.trim()) {
    throw new ResearchIngestionParseError("no_extractable_text", "文件没有可提取文本；PDF 可能是扫描件");
  }
  return {
    parserVersion: RESEARCH_DOCUMENT_PARSER_VERSION,
    normalizedTextHash: sha256(text), normalizedCharCount: text.length,
    blocks, chunks: createChunks(blocks, chunkTargetChars)
  };
}

function parseUtf8Source(input: { bytes: Buffer; mimeType: "text/plain" | "text/markdown"; chunkTargetChars?: number }): ParsedResearchSource {
  assertSourceSize(input.bytes);
  const text = decodeText(input.bytes);
  if (text.length > RESEARCH_PARSER_LIMITS.maxNormalizedChars) {
    throw new ResearchIngestionParseError("source_too_large", "文本超过字符解析上限");
  }
  const blocks = createTextBlocks(text, input.mimeType === "text/markdown");
  if (!blocks.length) throw new ResearchIngestionParseError("invalid_text", "文本没有可解析内容");
  return {
    parserVersion: RESEARCH_DOCUMENT_PARSER_VERSION,
    normalizedTextHash: sha256(text), normalizedCharCount: text.length,
    blocks, chunks: createChunks(blocks, input.chunkTargetChars)
  };
}

interface PdfTextItem {
  str: string;
  width: number;
  height: number;
  transform: number[];
  hasEOL: boolean;
}

function isPdfTextItem(value: unknown): value is PdfTextItem {
  return Boolean(value && typeof value === "object" && "str" in value && typeof (value as PdfTextItem).str === "string");
}

function pdfPageLines(items: PdfTextItem[]): string[] {
  const lines: string[] = [];
  let current = "";
  let lastY: number | null = null;
  let lastEndX: number | null = null;
  let lastHeight = 0;
  const flush = () => {
    const value = current.replace(/[\t ]+/g, " ").trim();
    if (value) lines.push(value);
    current = "";
    lastEndX = null;
  };
  for (const item of items) {
    const x = Number(item.transform?.[4] ?? 0);
    const y = Number(item.transform?.[5] ?? 0);
    const height = Math.max(1, Math.abs(Number(item.height || item.transform?.[3] || 1)));
    if (lastY !== null && Math.abs(y - lastY) > Math.max(2, Math.min(height, lastHeight || height) * 0.55)) flush();
    if (current && item.str && lastEndX !== null && x - lastEndX > Math.max(1.5, height * 0.12)
      && !/\s$/.test(current) && !/^\s/.test(item.str)) current += " ";
    current += item.str;
    lastY = y;
    lastEndX = x + Math.max(0, Number(item.width || 0));
    lastHeight = height;
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

async function parsePdfSource(bytes: Buffer, chunkTargetChars?: number): Promise<ParsedResearchSource> {
  assertSourceSize(bytes);
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new ResearchIngestionParseError("damaged_pdf", "PDF 文件头无效");
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    disableAutoFetch: true,
    disableStream: true,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    verbosity: 0
  });
  let document: Awaited<typeof loadingTask.promise> | null = null;
  try {
    document = await loadingTask.promise;
    if (document.numPages > RESEARCH_PARSER_LIMITS.maxPdfPages) {
      throw new ResearchIngestionParseError("pdf_page_limit", "PDF 页数超过解析上限");
    }
    // Empty-password encryption opens successfully; inspect the parsed encryption dictionary.
    const { info } = await document.getMetadata();
    if ("EncryptFilterName" in info && info.EncryptFilterName) {
      throw new ResearchIngestionParseError("encrypted_pdf", "加密 PDF 不允许进入自动解析流程");
    }
    const seeds: LocatedBlockSeed[] = [];
    let itemCount = 0;
    let extractedChars = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
        const items: PdfTextItem[] = [];
        for (const item of content.items) if (isPdfTextItem(item)) items.push(item);
        itemCount += items.length;
        if (itemCount > RESEARCH_PARSER_LIMITS.maxPdfTextItems) {
          throw new ResearchIngestionParseError("pdf_text_item_limit", "PDF 文本项数量超过解析上限");
        }
        const lines = pdfPageLines(items);
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          extractedChars += lines[lineIndex]!.length;
          if (extractedChars > RESEARCH_PARSER_LIMITS.maxNormalizedChars) {
            throw new ResearchIngestionParseError("source_too_large", "PDF 提取文本超过字符上限");
          }
          seeds.push({
            kind: "paragraph", text: lines[lineIndex]!, headingLevel: null,
            locator: {
              sourceKind: "pdf", lineStart: lineIndex + 1, lineEnd: lineIndex + 1,
              pageStart: pageNumber, pageEnd: pageNumber
            }
          });
        }
      } finally {
        page.cleanup();
      }
    }
    const located = createLocatedBlocks(seeds);
    return parsedResult(located.text, located.blocks, chunkTargetChars);
  } catch (error) {
    if (error instanceof ResearchIngestionParseError) throw error;
    const name = (error as Error)?.name ?? "";
    if (name === "PasswordException") throw new ResearchIngestionParseError("encrypted_pdf", "PDF 已加密或需要密码");
    throw new ResearchIngestionParseError("damaged_pdf", `PDF 结构损坏，无法解析：${String((error as Error)?.message ?? error).slice(0, 300)}`);
  } finally {
    if (document) await document.cleanup().catch(() => undefined);
    await loadingTask.destroy().catch(() => undefined);
  }
}

const WORDPROCESSINGML_URIS = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main"
]);

function isWordTag(tag: SaxesTagNS, local: string): boolean {
  return tag.local === local && WORDPROCESSINGML_URIS.has(tag.uri);
}

function wordAttribute(tag: SaxesTagNS, local: string): string | null {
  for (const attribute of Object.values(tag.attributes)) {
    if (attribute.local === local && WORDPROCESSINGML_URIS.has(attribute.uri)) return attribute.value;
  }
  return null;
}

function decodeXml(bytes: Buffer): string {
  let value: string;
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) value = bytes.subarray(2).toString("utf16le");
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      const swapped = Buffer.from(bytes.subarray(2));
      swapped.swap16();
      value = swapped.toString("utf16le");
    } else if (bytes[0] === 0x3c && bytes[1] === 0x00) value = bytes.toString("utf16le");
    else if (bytes[0] === 0x00 && bytes[1] === 0x3c) {
      const swapped = Buffer.from(bytes);
      swapped.swap16();
      value = swapped.toString("utf16le");
    } else value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    throw new ResearchIngestionParseError("damaged_docx", "DOCX XML 编码无效");
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(value)) {
    throw new ResearchIngestionParseError("unsafe_xml", "DOCX XML 含 DTD/实体声明，已拒绝解析");
  }
  return value;
}

interface DocxStyle { styleId: string; name: string | null; basedOn: string | null; outlineLevel: number | null }

function parseDocxStyles(bytes: Buffer | undefined): Map<string, number> {
  if (!bytes) return new Map();
  const xml = decodeXml(bytes);
  const parser = new SaxesParser({ xmlns: true, position: true });
  const styles = new Map<string, DocxStyle>();
  let current: DocxStyle | null = null;
  parser.on("opentag", (tag) => {
    if (isWordTag(tag, "style")) {
      if (wordAttribute(tag, "type") === "paragraph") {
        current = { styleId: wordAttribute(tag, "styleId") ?? "", name: null, basedOn: null, outlineLevel: null };
      }
    } else if (current && isWordTag(tag, "name")) current.name = wordAttribute(tag, "val");
    else if (current && isWordTag(tag, "basedOn")) current.basedOn = wordAttribute(tag, "val");
    else if (current && isWordTag(tag, "outlineLvl")) {
      const value = Number(wordAttribute(tag, "val"));
      if (Number.isInteger(value) && value >= 0 && value <= 8) current.outlineLevel = value + 1;
    }
  });
  parser.on("closetag", (tag) => {
    if (current && isWordTag(tag, "style")) {
      if (current.styleId) styles.set(current.styleId, current);
      current = null;
    }
  });
  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof ResearchIngestionParseError) throw error;
    throw new ResearchIngestionParseError("damaged_docx", `DOCX styles.xml 损坏：${String((error as Error)?.message ?? error).slice(0, 300)}`);
  }
  const resolved = new Map<string, number>();
  const resolveStyle = (styleId: string, seen = new Set<string>()): number | null => {
    if (seen.has(styleId)) return null;
    seen.add(styleId);
    const style = styles.get(styleId);
    const label = `${styleId} ${style?.name ?? ""}`;
    const named = /(?:heading|标题)\s*([1-6])/i.exec(label);
    const level = style?.outlineLevel ?? (named ? Number(named[1]) : null)
      ?? (style?.basedOn ? resolveStyle(style.basedOn, seen) : null);
    if (level !== null) resolved.set(styleId, Math.max(1, Math.min(6, level)));
    return level;
  };
  for (const styleId of styles.keys()) resolveStyle(styleId);
  return resolved;
}

function parseDocxDocument(bytes: Buffer, styleLevels: Map<string, number>): LocatedBlockSeed[] {
  const xml = decodeXml(bytes);
  const parser = new SaxesParser({ xmlns: true, position: true });
  const seeds: LocatedBlockSeed[] = [];
  let paragraphIndex = 0;
  let extractedChars = 0;
  let paragraph: { parts: string[]; styleId: string | null; outlineLevel: number | null } | null = null;
  let textDepth = 0;
  parser.on("opentag", (tag) => {
    if (isWordTag(tag, "p")) paragraph = { parts: [], styleId: null, outlineLevel: null };
    else if (paragraph && isWordTag(tag, "pStyle")) paragraph.styleId = wordAttribute(tag, "val");
    else if (paragraph && isWordTag(tag, "outlineLvl")) {
      const value = Number(wordAttribute(tag, "val"));
      if (Number.isInteger(value) && value >= 0 && value <= 8) paragraph.outlineLevel = value + 1;
    } else if (paragraph && isWordTag(tag, "t")) textDepth += 1;
    else if (paragraph && isWordTag(tag, "tab")) paragraph.parts.push("\t");
    else if (paragraph && (isWordTag(tag, "br") || isWordTag(tag, "cr"))) paragraph.parts.push("\n");
    else if (paragraph && isWordTag(tag, "noBreakHyphen")) paragraph.parts.push("‑");
  });
  parser.on("text", (text) => {
    if (paragraph && textDepth > 0) {
      extractedChars += text.length;
      if (extractedChars > RESEARCH_PARSER_LIMITS.maxNormalizedChars) {
        throw new ResearchIngestionParseError("source_too_large", "DOCX 提取文本超过字符上限");
      }
      paragraph.parts.push(text);
    }
  });
  parser.on("closetag", (tag) => {
    if (paragraph && isWordTag(tag, "t")) textDepth = Math.max(0, textDepth - 1);
    if (paragraph && isWordTag(tag, "p")) {
      paragraphIndex += 1;
      if (paragraphIndex > RESEARCH_PARSER_LIMITS.maxDocxParagraphs) {
        throw new ResearchIngestionParseError("archive_size_limit", "DOCX 段落数量超过解析上限");
      }
      const text = paragraph.parts.join("").replace(/\r\n?/g, "\n").trim();
      if (text) {
        const headingLevel = paragraph.outlineLevel ?? (paragraph.styleId ? styleLevels.get(paragraph.styleId) ?? null : null);
        seeds.push({
          kind: headingLevel ? "heading" : "paragraph", text, headingLevel,
          locator: {
            sourceKind: "docx", lineStart: paragraphIndex, lineEnd: paragraphIndex,
            paragraphStart: paragraphIndex, paragraphEnd: paragraphIndex
          }
        });
      }
      paragraph = null;
      textDepth = 0;
    }
  });
  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof ResearchIngestionParseError) throw error;
    throw new ResearchIngestionParseError("damaged_docx", `DOCX document.xml 损坏：${String((error as Error)?.message ?? error).slice(0, 300)}`);
  }
  return seeds;
}

function assertSafeArchiveEntry(entry: Entry): void {
  const name = entry.fileName;
  const segments = name.split("/");
  if (validateFileName(name) || name.includes("\\") || name.includes("\0") || name.startsWith("/")
    || /^[a-zA-Z]:/.test(name) || segments.some((segment) => segment === "..")) {
    throw new ResearchIngestionParseError("archive_path_traversal", "DOCX ZIP 含不安全路径");
  }
  if (entry.isEncrypted()) throw new ResearchIngestionParseError("encrypted_docx", "加密 DOCX 不允许进入自动解析流程");
  if (!entry.canDecodeFileData()) throw new ResearchIngestionParseError("damaged_docx", "DOCX 使用不支持或加密的压缩方式");
  if (entry.uncompressedSize > RESEARCH_PARSER_LIMITS.maxDocxEntryBytes) {
    throw new ResearchIngestionParseError("archive_size_limit", "DOCX 单个 ZIP 条目超过解压上限");
  }
  if (entry.uncompressedSize > 1024 * 1024
    && entry.uncompressedSize / Math.max(1, entry.compressedSize) > RESEARCH_PARSER_LIMITS.maxDocxCompressionRatio) {
    throw new ResearchIngestionParseError("archive_compression_ratio", "DOCX ZIP 条目压缩比异常");
  }
  if (/(?:^|\/)vbaProject\.bin$/i.test(name)) {
    throw new ResearchIngestionParseError("macro_not_allowed", "DOCX 含宏项目，禁止解析");
  }
}

async function readZipEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
  const stream = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > entry.uncompressedSize || size > RESEARCH_PARSER_LIMITS.maxDocxEntryBytes) {
      stream.destroy();
      throw new ResearchIngestionParseError("archive_size_limit", "DOCX ZIP 实际解压大小超过声明或安全上限");
    }
    chunks.push(bytes);
  }
  if (size !== entry.uncompressedSize) throw new ResearchIngestionParseError("damaged_docx", "DOCX ZIP 条目大小与中央目录不一致");
  return Buffer.concat(chunks, size);
}

async function parseDocxSource(bytes: Buffer, chunkTargetChars?: number): Promise<ParsedResearchSource> {
  assertSourceSize(bytes);
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new ResearchIngestionParseError("damaged_docx", "DOCX ZIP 文件头无效");
  }
  let zip: ZipFile | null = null;
  try {
    zip = await fromBufferPromise(bytes, {
      autoClose: true, lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false
    });
    if (zip.entryCount > RESEARCH_PARSER_LIMITS.maxDocxEntries) {
      throw new ResearchIngestionParseError("archive_entry_limit", "DOCX ZIP 条目数量超过上限");
    }
    const selected = new Map<string, Buffer>();
    let declaredTotal = 0;
    let count = 0;
    for await (const entry of zip.eachEntry()) {
      count += 1;
      if (count > RESEARCH_PARSER_LIMITS.maxDocxEntries) {
        throw new ResearchIngestionParseError("archive_entry_limit", "DOCX ZIP 条目数量超过上限");
      }
      assertSafeArchiveEntry(entry);
      declaredTotal += entry.uncompressedSize;
      if (!Number.isSafeInteger(declaredTotal) || declaredTotal > RESEARCH_PARSER_LIMITS.maxDocxTotalBytes) {
        throw new ResearchIngestionParseError("archive_size_limit", "DOCX ZIP 解压后总大小超过上限");
      }
      const lowerName = entry.fileName.toLowerCase();
      if (!["[content_types].xml", "word/document.xml", "word/styles.xml"].includes(lowerName)) continue;
      if (selected.has(lowerName)) throw new ResearchIngestionParseError("damaged_docx", `DOCX 含重复关键条目：${entry.fileName}`);
      selected.set(lowerName, await readZipEntry(zip, entry));
    }
    const contentTypesBytes = selected.get("[content_types].xml");
    const documentBytes = selected.get("word/document.xml");
    if (!contentTypesBytes || !documentBytes) throw new ResearchIngestionParseError("damaged_docx", "DOCX 缺少必要的内容类型或 document.xml");
    const contentTypes = decodeXml(contentTypesBytes);
    if (/macroEnabled|vbaProject/i.test(contentTypes)) {
      throw new ResearchIngestionParseError("macro_not_allowed", "DOCX 内容类型声明包含宏");
    }
    if (!/wordprocessingml\.document\.main\+xml/i.test(contentTypes)) {
      throw new ResearchIngestionParseError("damaged_docx", "ZIP 不是有效的 WordprocessingML DOCX");
    }
    const styleLevels = parseDocxStyles(selected.get("word/styles.xml"));
    const located = createLocatedBlocks(parseDocxDocument(documentBytes, styleLevels));
    return parsedResult(located.text, located.blocks, chunkTargetChars);
  } catch (error) {
    if (error instanceof ResearchIngestionParseError) throw error;
    const message = String((error as Error)?.message ?? error);
    if (/invalid (?:relative|absolute) path|backslash|directory traversal/i.test(message)) {
      throw new ResearchIngestionParseError("archive_path_traversal", "DOCX ZIP 含不安全路径");
    }
    throw new ResearchIngestionParseError("damaged_docx", `DOCX ZIP 损坏，无法解析：${message.slice(0, 300)}`);
  } finally {
    if (zip?.isOpen) zip.close();
  }
}

/** Synchronous compatibility entry. Binary Office/PDF parsing is intentionally async. */
export function parseResearchSource(input: {
  bytes: Buffer;
  mimeType: ResearchObjectMimeType;
  chunkTargetChars?: number;
}): ParsedResearchSource {
  if (input.mimeType === "application/pdf" || input.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    throw new ResearchIngestionParseError(
      "unsupported_format",
      `${input.mimeType === "application/pdf" ? "PDF" : "DOCX"} 必须使用安全异步解析入口 parseResearchSourceAsync`
    );
  }
  return parseUtf8Source({
    bytes: input.bytes, mimeType: input.mimeType as "text/plain" | "text/markdown",
    chunkTargetChars: input.chunkTargetChars
  });
}

/** Unified production parser. It never renders pages, executes PDF JavaScript/macros,
 * resolves XML entities, follows relationships, accesses the network, or extracts images. */
export async function parseResearchSourceAsync(input: {
  bytes: Buffer;
  mimeType: ResearchObjectMimeType;
  chunkTargetChars?: number;
}): Promise<ParsedResearchSource> {
  if (input.mimeType === "application/pdf") return parsePdfSource(input.bytes, input.chunkTargetChars);
  if (input.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return parseDocxSource(input.bytes, input.chunkTargetChars);
  }
  return parseUtf8Source({
    bytes: input.bytes, mimeType: input.mimeType as "text/plain" | "text/markdown",
    chunkTargetChars: input.chunkTargetChars
  });
}
