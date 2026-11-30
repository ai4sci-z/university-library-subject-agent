import { createHash } from "node:crypto";
import { z } from "zod";

const stableKey = z.string().trim().min(1).max(255).regex(/^[^\s]+$/);
const boundedText = z.string().trim().min(1).max(200_000);

export const researchSummaryModelOutputSchema = z.object({
  summary: boundedText,
  keyPoints: z.array(boundedText).max(100),
  limitations: z.array(boundedText).max(100),
  disagreements: z.array(boundedText).max(100),
  anchors: z.array(z.object({
    chunkKey: stableKey,
    quote: z.string().min(1).max(20_000),
    claimHint: z.string().trim().min(1).max(2_000).optional()
  }).strict()).min(1).max(500)
}).strict();

export type ResearchSummaryModelOutput = z.infer<typeof researchSummaryModelOutputSchema>;

export const researchSummaryInputChunkSchema = z.object({
  chunkKey: stableKey,
  sectionKey: stableKey,
  sectionTitle: z.string().trim().min(1).max(1_000).optional(),
  ordinal: z.number().int().min(0),
  text: z.string().min(1).max(2_000_000)
}).strict();

export type ResearchSummaryInputChunk = z.infer<typeof researchSummaryInputChunkSchema>;

export interface ResearchSummarySectionGroup {
  sectionKey: string;
  sectionTitle?: string;
  chunks: ResearchSummaryInputChunk[];
}

export interface LocatedResearchSummaryAnchor {
  chunkKey: string;
  quote: string;
  claimHint?: string;
  startOffset: number;
  endOffset: number;
  offsetUnit: "utf16_code_unit";
  quoteHash: string;
}

export interface MaterializedResearchSummary {
  inputHash: string;
  outputHash: string;
  sections: ResearchSummarySectionGroup[];
  output: Omit<ResearchSummaryModelOutput, "anchors"> & { anchors: LocatedResearchSummaryAnchor[] };
}

export type ResearchSummaryContractErrorCode =
  | "invalid_input"
  | "invalid_output"
  | "duplicate_chunk"
  | "section_conflict"
  | "unknown_chunk"
  | "quote_not_found"
  | "quote_ambiguous"
  | "duplicate_anchor";

export class ResearchSummaryContractError extends Error {
  constructor(public readonly code: ResearchSummaryContractErrorCode, message: string) {
    super(message);
    this.name = "ResearchSummaryContractError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function compareChunks(left: ResearchSummaryInputChunk, right: ResearchSummaryInputChunk): number {
  return left.sectionKey.localeCompare(right.sectionKey)
    || left.ordinal - right.ordinal
    || left.chunkKey.localeCompare(right.chunkKey);
}

/**
 * Canonicalizes chunks independently of database return order. A section title is metadata for
 * one stable section identity, so conflicting titles are rejected instead of silently picking one.
 */
export function groupResearchSummaryChunks(value: unknown): ResearchSummarySectionGroup[] {
  const parsed = z.array(researchSummaryInputChunkSchema).min(1).max(100_000).safeParse(value);
  if (!parsed.success) throw new ResearchSummaryContractError("invalid_input", "摘要输入不符合版本化 chunk 契约");

  const chunks = [...parsed.data].sort(compareChunks);
  const chunkKeys = new Set<string>();
  const sections = new Map<string, ResearchSummarySectionGroup>();
  for (const chunk of chunks) {
    if (chunkKeys.has(chunk.chunkKey)) {
      throw new ResearchSummaryContractError("duplicate_chunk", `摘要输入存在重复 chunkKey：${chunk.chunkKey}`);
    }
    chunkKeys.add(chunk.chunkKey);
    const existing = sections.get(chunk.sectionKey);
    if (existing) {
      if (existing.sectionTitle !== chunk.sectionTitle) {
        throw new ResearchSummaryContractError("section_conflict", `同一 sectionKey 存在冲突标题：${chunk.sectionKey}`);
      }
      existing.chunks.push(chunk);
    } else {
      sections.set(chunk.sectionKey, {
        sectionKey: chunk.sectionKey,
        ...(chunk.sectionTitle === undefined ? {} : { sectionTitle: chunk.sectionTitle }),
        chunks: [chunk]
      });
    }
  }
  return [...sections.values()];
}

export function hashResearchSummaryInput(chunks: unknown): string {
  return sha256(stableJson({ schemaVersion: 1, sections: groupResearchSummaryChunks(chunks) }));
}

function locateUniqueQuote(chunk: ResearchSummaryInputChunk, quote: string): { startOffset: number; endOffset: number } {
  const startOffset = chunk.text.indexOf(quote);
  if (startOffset < 0) {
    throw new ResearchSummaryContractError("quote_not_found", `锚点原文未在 chunk 中逐字出现：${chunk.chunkKey}`);
  }
  if (chunk.text.indexOf(quote, startOffset + 1) >= 0) {
    throw new ResearchSummaryContractError("quote_ambiguous", `锚点原文在 chunk 中出现多次，无法唯一定位：${chunk.chunkKey}`);
  }
  return { startOffset, endOffset: startOffset + quote.length };
}

/**
 * Validates the strict model DTO, then derives offsets and hashes on the server. Model-supplied
 * offsets/hashes are unknown fields and therefore rejected by the strict schema.
 */
export function materializeResearchSummary(
  chunksValue: unknown,
  modelOutputValue: unknown
): MaterializedResearchSummary {
  const sections = groupResearchSummaryChunks(chunksValue);
  const parsedOutput = researchSummaryModelOutputSchema.safeParse(modelOutputValue);
  if (!parsedOutput.success) {
    throw new ResearchSummaryContractError("invalid_output", "模型摘要输出不符合严格结构契约");
  }

  const chunks = new Map(sections.flatMap((section) => section.chunks).map((chunk) => [chunk.chunkKey, chunk]));
  const seenAnchors = new Set<string>();
  const anchors = parsedOutput.data.anchors.map((anchor) => {
    const chunk = chunks.get(anchor.chunkKey);
    if (!chunk) throw new ResearchSummaryContractError("unknown_chunk", `锚点引用未知 chunkKey：${anchor.chunkKey}`);
    const { startOffset, endOffset } = locateUniqueQuote(chunk, anchor.quote);
    const quoteHash = sha256(anchor.quote);
    const identity = `${anchor.chunkKey}\0${startOffset}\0${endOffset}\0${quoteHash}`;
    if (seenAnchors.has(identity)) {
      throw new ResearchSummaryContractError("duplicate_anchor", `模型摘要输出包含重复锚点：${anchor.chunkKey}`);
    }
    seenAnchors.add(identity);
    return {
      chunkKey: anchor.chunkKey,
      quote: anchor.quote,
      ...(anchor.claimHint === undefined ? {} : { claimHint: anchor.claimHint }),
      startOffset,
      endOffset,
      offsetUnit: "utf16_code_unit" as const,
      quoteHash
    };
  }).sort((left, right) => left.chunkKey.localeCompare(right.chunkKey)
    || left.startOffset - right.startOffset
    || left.endOffset - right.endOffset
    || (left.claimHint ?? "").localeCompare(right.claimHint ?? ""));

  const inputHash = sha256(stableJson({ schemaVersion: 1, sections }));
  const output = {
    summary: parsedOutput.data.summary,
    keyPoints: parsedOutput.data.keyPoints,
    limitations: parsedOutput.data.limitations,
    disagreements: parsedOutput.data.disagreements,
    anchors
  };
  const outputHash = sha256(stableJson({ schemaVersion: 1, inputHash, output }));
  return { inputHash, outputHash, sections, output };
}
