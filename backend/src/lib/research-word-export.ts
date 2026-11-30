import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

export const RESEARCH_WORD_EXPORT_SCHEMA_VERSION = "research-word-export-v1";
export const RESEARCH_WORD_EXPORT_GENERATOR_VERSION = "ooxml-academic-v2";

/**
 * A resolved, Word-native academic style map.  Values are OOXML units:
 * half-points for font sizes, twentieths of a point for spacing, and DXA for
 * page/table geometry.  It is deliberately exported so a later render gate
 * can audit the package against the exact same contract.
 */
export const ACADEMIC_WORD_STYLE_TOKENS = Object.freeze({
  version: "academic-manuscript-v1",
  basePreset: "narrative_proposal",
  page: Object.freeze({
    widthDxa: 12_240,
    heightDxa: 15_840,
    marginTopDxa: 1_440,
    marginRightDxa: 1_440,
    marginBottomDxa: 1_440,
    marginLeftDxa: 1_440,
    headerDistanceDxa: 708,
    footerDistanceDxa: 708,
    contentWidthDxa: 9_360
  }),
  typography: Object.freeze({
    latinFont: "Times New Roman",
    eastAsiaFont: "SimSun",
    bodyHalfPoints: 22,
    bodyAfterTwips: 160,
    bodyLineTwips: 320,
    titleHalfPoints: 40,
    heading1HalfPoints: 32,
    heading2HalfPoints: 26,
    heading3HalfPoints: 24,
    headingColor: "1F4D78",
    mutedColor: "666666"
  }),
  headings: Object.freeze({
    h1BeforeTwips: 360,
    h1AfterTwips: 200,
    h2BeforeTwips: 240,
    h2AfterTwips: 120,
    h3BeforeTwips: 160,
    h3AfterTwips: 80
  }),
  lists: Object.freeze({
    markerAlignedAtDxa: 260,
    textIndentAtDxa: 540,
    hangingDxa: 280,
    afterTwips: 80,
    lineTwips: 290
  }),
  tables: Object.freeze({
    widthDxa: 9_360,
    indentDxa: 120,
    cellMarginTopDxa: 80,
    cellMarginBottomDxa: 80,
    cellMarginStartDxa: 120,
    cellMarginEndDxa: 120,
    headerFill: "F4F6F9",
    borderColor: "A6A6A6"
  })
} as const);

export const RESEARCH_WORD_EQUATION_POLICY = "escaped-text-placeholder-v1" as const;
export const RESEARCH_WORD_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TOTAL_CHARACTERS = 2_000_000;
const MAX_TOTAL_BLOCKS = 5_000;
export const RESEARCH_WORD_BLOCK_LIMITS = Object.freeze({
  listItems: 200,
  groupBlocks: 500,
  totalBlocks: MAX_TOTAL_BLOCKS,
  maxListOrdinal: 2_147_483_647
});
const MAX_ZIP_PARTS = 32;
const MAX_ZIP_PART_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_BYTES = 32 * 1024 * 1024;

function isValidXmlText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x9 || code === 0xa || code === 0xd) continue;
    if (code < 0x20 || code === 0xfffe || code === 0xffff) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function xmlText(max: number) {
  return z.string().max(max).refine(isValidXmlText, "text contains characters forbidden by XML 1.0");
}

const identifierSchema = z.string().uuid();
const hashSchema = z.string().regex(SHA256);

const textInlineSchema = z.object({
  kind: z.literal("text"),
  text: xmlText(60_000),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  code: z.boolean().optional()
}).strict();

const citationInlineSchema = z.object({
  kind: z.literal("citation"),
  referenceKey: z.string().regex(SAFE_KEY)
}).strict();

const footnoteInlineSchema = z.object({
  kind: z.literal("footnote"),
  text: xmlText(8_000).min(1)
}).strict();

const endnoteInlineSchema = z.object({
  kind: z.literal("endnote"),
  text: xmlText(8_000).min(1)
}).strict();

export const researchWordInlineSchema = z.discriminatedUnion("kind", [
  textInlineSchema,
  citationInlineSchema,
  footnoteInlineSchema,
  endnoteInlineSchema
]);

const inlineListSchema = z.array(researchWordInlineSchema).min(1).max(200);

const paragraphBlockSchema = z.object({
  kind: z.literal("paragraph"),
  runs: inlineListSchema
}).strict();

const listItemsSchema = z.array(z.object({ runs: inlineListSchema }).strict()).min(1).max(RESEARCH_WORD_BLOCK_LIMITS.listItems);
const bulletListBlockSchema = z.object({
  kind: z.literal("bullet_list"),
  items: listItemsSchema
}).strict();
const numberedListBlockSchema = z.object({
  kind: z.literal("numbered_list"),
  items: listItemsSchema,
  start: z.number().int().min(0).max(RESEARCH_WORD_BLOCK_LIMITS.maxListOrdinal).optional(),
  delimiter: z.enum([".", ")"]).optional(),
  continuePrevious: z.boolean().optional()
}).strict();

const codeBlockSchema = z.object({
  kind: z.literal("code"),
  code: xmlText(120_000),
  language: z.string().trim().regex(/^[A-Za-z0-9_+#.-]{1,32}$/).optional()
}).strict();

const tableBlockSchema = z.object({
  kind: z.literal("table"),
  caption: xmlText(500).min(1).optional(),
  columns: z.array(z.object({
    key: z.string().regex(SAFE_KEY),
    title: xmlText(500).min(1),
    widthDxa: z.number().int().min(240).max(9_360),
    align: z.enum(["left", "center", "right"]).default("left")
  }).strict()).min(1).max(20),
  rows: z.array(z.object({ cells: z.array(xmlText(20_000)).max(20) }).strict()).max(500)
}).strict();

const equationBlockSchema = z.object({
  kind: z.literal("equation"),
  latex: xmlText(20_000).min(1),
  altText: xmlText(2_000).min(1).optional()
}).strict();

export const researchWordBlockSchema = z.discriminatedUnion("kind", [
  paragraphBlockSchema,
  bulletListBlockSchema,
  numberedListBlockSchema,
  codeBlockSchema,
  tableBlockSchema,
  equationBlockSchema
]);

const sectionSchema = z.object({
  sectionKey: z.string().regex(SAFE_KEY),
  heading: xmlText(500).trim().min(1),
  level: z.number().int().min(1).max(3),
  sortOrder: z.number().int().min(0),
  blocks: z.array(researchWordBlockSchema).max(RESEARCH_WORD_BLOCK_LIMITS.groupBlocks),
  continuationGroups: z.array(z.array(researchWordBlockSchema).min(1).max(RESEARCH_WORD_BLOCK_LIMITS.groupBlocks))
    .max(Math.ceil(MAX_TOTAL_BLOCKS / RESEARCH_WORD_BLOCK_LIMITS.groupBlocks) - 1).optional()
}).strict();

const referenceSchema = z.object({
  key: z.string().regex(SAFE_KEY),
  text: xmlText(8_000).trim().min(1),
  doi: xmlText(255).trim().min(1).optional(),
  url: z.string().url().max(2_048).optional()
}).strict();

export const researchWordExportInputSchema = z.object({
  revision: z.object({
    projectPublicId: identifierSchema,
    manuscriptPublicId: identifierSchema,
    revisionPublicId: identifierSchema,
    revisionNumber: z.number().int().positive(),
    revisionContentHash: hashSchema,
    title: xmlText(500).trim().min(1),
    subtitle: xmlText(500).trim().min(1).optional(),
    sections: z.array(sectionSchema).min(1).max(200)
  }).strict(),
  references: z.array(referenceSchema).max(1_000).default([]),
  provenance: z.object({
    pipelineVersion: z.string().trim().regex(/^[A-Za-z0-9_.+-]{1,80}$/),
    planContentHash: hashSchema.optional(),
    contextPacketHash: hashSchema.optional(),
    sourceSnapshotHashes: z.array(hashSchema).max(1_000).default([])
  }).strict()
}).strict().superRefine((input, context) => {
  const sectionKeys = new Set<string>();
  const referenceKeys = new Set<string>();
  const citations = new Set<string>();
  let characters = input.revision.title.length + (input.revision.subtitle?.length ?? 0);
  let blockCount = 0;

  input.references.forEach((reference, index) => {
    if (referenceKeys.has(reference.key)) {
      context.addIssue({ code: "custom", path: ["references", index, "key"], message: "duplicate reference key" });
    }
    referenceKeys.add(reference.key);
    characters += reference.text.length + (reference.doi?.length ?? 0) + (reference.url?.length ?? 0);
  });

  const collectRuns = (runs: z.infer<typeof inlineListSchema>) => {
    for (const run of runs) {
      if (run.kind === "citation") citations.add(run.referenceKey);
      else characters += run.text.length;
    }
  };

  input.revision.sections.forEach((section, sectionIndex) => {
    if (section.sortOrder !== sectionIndex) {
      context.addIssue({ code: "custom", path: ["revision", "sections", sectionIndex, "sortOrder"], message: "sortOrder must equal the immutable array position" });
    }
    if (sectionKeys.has(section.sectionKey)) {
      context.addIssue({ code: "custom", path: ["revision", "sections", sectionIndex, "sectionKey"], message: "duplicate section key" });
    }
    sectionKeys.add(section.sectionKey);
    characters += section.heading.length;
    let previousNumbered: { next: number; delimiter: string } | null = null;
    const groups = [section.blocks, ...(section.continuationGroups ?? [])];
    groups.forEach((blocks, groupIndex) => {
      blockCount += blocks.length;
      blocks.forEach((block, blockIndex) => {
        const path = ["revision", "sections", sectionIndex, ...(groupIndex === 0 ? ["blocks"] : ["continuationGroups", groupIndex - 1]), blockIndex];
        if (block.kind === "numbered_list") {
          const start = block.start ?? 1;
          const delimiter = block.delimiter ?? ".";
          if (block.continuePrevious && (!previousNumbered || previousNumbered.next !== start || previousNumbered.delimiter !== delimiter)) {
            context.addIssue({ code: "custom", path, message: "numbered list continuation must match the preceding sequence" });
          }
          if (start + block.items.length - 1 > RESEARCH_WORD_BLOCK_LIMITS.maxListOrdinal) {
            context.addIssue({ code: "custom", path, message: "numbered list exceeds the Word ordinal range" });
          }
          previousNumbered = { next: start + block.items.length, delimiter };
        } else previousNumbered = null;
        if (block.kind === "paragraph") collectRuns(block.runs);
        if (block.kind === "bullet_list" || block.kind === "numbered_list") block.items.forEach((item) => collectRuns(item.runs));
        if (block.kind === "code") characters += block.code.length + (block.language?.length ?? 0);
        if (block.kind === "equation") characters += block.latex.length + (block.altText?.length ?? 0);
        if (block.kind === "table") {
          const width = block.columns.reduce((sum, column) => sum + column.widthDxa, 0);
          if (width !== ACADEMIC_WORD_STYLE_TOKENS.tables.widthDxa) {
            context.addIssue({ code: "custom", path: [...path, "columns"], message: "table column widths must sum to 9360 DXA" });
          }
          const columnKeys = new Set<string>();
          block.columns.forEach((column, columnIndex) => {
            if (columnKeys.has(column.key)) {
              context.addIssue({ code: "custom", path: [...path, "columns", columnIndex, "key"], message: "duplicate table column key" });
            }
            columnKeys.add(column.key);
            characters += column.title.length;
          });
          block.rows.forEach((row, rowIndex) => {
            if (row.cells.length !== block.columns.length) {
              context.addIssue({ code: "custom", path: [...path, "rows", rowIndex, "cells"], message: "table row width must match columns" });
            }
            characters += row.cells.reduce((sum, cell) => sum + cell.length, 0);
          });
        }
      });
    });
  });

  for (const key of citations) {
    if (!referenceKeys.has(key)) context.addIssue({ code: "custom", path: ["references"], message: `unresolved citation key: ${key}` });
  }
  if (blockCount > MAX_TOTAL_BLOCKS) context.addIssue({ code: "custom", path: ["revision", "sections"], message: `document exceeds ${MAX_TOTAL_BLOCKS} blocks` });
  if (characters > MAX_TOTAL_CHARACTERS) context.addIssue({ code: "custom", path: [], message: `document exceeds ${MAX_TOTAL_CHARACTERS} characters` });
});

export type ResearchWordInline = z.infer<typeof researchWordInlineSchema>;
export type ResearchWordBlock = z.infer<typeof researchWordBlockSchema>;
export type ResearchWordExportInput = z.infer<typeof researchWordExportInputSchema>;

export type ResearchWordExportManifest = {
  schemaVersion: typeof RESEARCH_WORD_EXPORT_SCHEMA_VERSION;
  generatorVersion: typeof RESEARCH_WORD_EXPORT_GENERATOR_VERSION;
  styleTokenVersion: typeof ACADEMIC_WORD_STYLE_TOKENS.version;
  equationPolicy: typeof RESEARCH_WORD_EQUATION_POLICY;
  exportId: string;
  generatedAt: string;
  revision: {
    projectPublicId: string;
    manuscriptPublicId: string;
    revisionPublicId: string;
    revisionNumber: number;
    revisionContentHash: string;
  };
  semanticContentHash: string;
  provenance: ResearchWordExportInput["provenance"];
  privacy: {
    creatorRemoved: true;
    lastModifiedByRemoved: true;
    customPropertiesRemoved: true;
    revisionSessionIdsRemoved: true;
  };
  packageSha256: string;
  parts: Array<{ path: string; bytes: number; sha256: string }>;
};

export type ResearchWordExportDependencies = {
  now: () => Date;
  uuid: () => string;
};

export type ResearchWordExportResult = {
  bytes: Buffer;
  mediaType: typeof RESEARCH_WORD_MEDIA_TYPE;
  filename: string;
  sha256: string;
  manifest: ResearchWordExportManifest;
};

type Note = { id: number; text: string };
type ZipPart = { path: string; bytes: Buffer };

const defaultDependencies: ResearchWordExportDependencies = {
  now: () => new Date(),
  uuid: () => randomUUID()
};

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function textRun(text: string, properties = ""): string {
  const pieces = text.split("\n");
  const body = pieces.map((piece, index) => `${index > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${xmlEscape(piece)}</w:t>`).join("");
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ""}${body}</w:r>`;
}

function inlineRuns(
  runs: ResearchWordInline[],
  references: Map<string, number>,
  footnotes: Note[],
  endnotes: Note[]
): string {
  return runs.map((run) => {
    if (run.kind === "text") {
      const properties = [
        run.bold ? "<w:b/><w:bCs/>" : "",
        run.italic ? "<w:i/><w:iCs/>" : "",
        run.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:shd w:fill="F4F4F4"/>' : ""
      ].join("");
      return textRun(run.text, properties);
    }
    if (run.kind === "citation") {
      const number = references.get(run.referenceKey);
      if (!number) throw new Error("REFERENCE_LOOKUP_INVARIANT");
      return `<w:hyperlink w:anchor="_REF${String(number).padStart(4, "0")}" w:history="1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>[${number}]</w:t></w:r></w:hyperlink>`;
    }
    if (run.kind === "footnote") {
      const id = footnotes.length + 1;
      footnotes.push({ id, text: run.text });
      return `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
    }
    const id = endnotes.length + 1;
    endnotes.push({ id, text: run.text });
    return `<w:r><w:rPr><w:rStyle w:val="EndnoteReference"/></w:rPr><w:endnoteReference w:id="${id}"/></w:r>`;
  }).join("");
}

function paragraph(inner: string, style = "Normal", properties = ""): string {
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/>${properties}</w:pPr>${inner}</w:p>`;
}

function stylesXml(): string {
  const tokens = ACADEMIC_WORD_STYLE_TOKENS;
  const fonts = `<w:rFonts w:ascii="${tokens.typography.latinFont}" w:hAnsi="${tokens.typography.latinFont}" w:eastAsia="${tokens.typography.eastAsiaFont}"/>`;
  const paragraphStyle = (id: string, name: string, basedOn: string, pPr: string, rPr: string, extra = "") =>
    `<w:style w:type="paragraph" w:styleId="${id}"${extra}><w:name w:val="${name}"/><w:basedOn w:val="${basedOn}"/><w:qFormat/>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}</w:style>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr>${fonts}<w:sz w:val="${tokens.typography.bodyHalfPoints}"/><w:szCs w:val="${tokens.typography.bodyHalfPoints}"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="${tokens.typography.bodyAfterTwips}" w:line="${tokens.typography.bodyLineTwips}" w:lineRule="auto"/><w:jc w:val="both"/></w:pPr></w:pPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="160" w:line="320" w:lineRule="auto"/><w:jc w:val="both"/></w:pPr><w:rPr>${fonts}<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
  ${paragraphStyle("Title", "Title", "Normal", '<w:spacing w:before="0" w:after="240"/><w:jc w:val="center"/><w:keepNext/>', `${fonts}<w:b/><w:bCs/><w:sz w:val="${tokens.typography.titleHalfPoints}"/><w:szCs w:val="${tokens.typography.titleHalfPoints}"/>`)}
  ${paragraphStyle("Subtitle", "Subtitle", "Normal", '<w:spacing w:after="360"/><w:jc w:val="center"/>', `${fonts}<w:i/><w:iCs/><w:color w:val="${tokens.typography.mutedColor}"/><w:sz w:val="24"/><w:szCs w:val="24"/>`)}
  ${paragraphStyle("Heading1", "heading 1", "Normal", `<w:keepNext/><w:keepLines/><w:outlineLvl w:val="0"/><w:spacing w:before="${tokens.headings.h1BeforeTwips}" w:after="${tokens.headings.h1AfterTwips}"/>`, `${fonts}<w:b/><w:bCs/><w:color w:val="${tokens.typography.headingColor}"/><w:sz w:val="${tokens.typography.heading1HalfPoints}"/><w:szCs w:val="${tokens.typography.heading1HalfPoints}"/>`)}
  ${paragraphStyle("Heading2", "heading 2", "Normal", `<w:keepNext/><w:keepLines/><w:outlineLvl w:val="1"/><w:spacing w:before="${tokens.headings.h2BeforeTwips}" w:after="${tokens.headings.h2AfterTwips}"/>`, `${fonts}<w:b/><w:bCs/><w:color w:val="${tokens.typography.headingColor}"/><w:sz w:val="${tokens.typography.heading2HalfPoints}"/><w:szCs w:val="${tokens.typography.heading2HalfPoints}"/>`)}
  ${paragraphStyle("Heading3", "heading 3", "Normal", `<w:keepNext/><w:keepLines/><w:outlineLvl w:val="2"/><w:spacing w:before="${tokens.headings.h3BeforeTwips}" w:after="${tokens.headings.h3AfterTwips}"/>`, `${fonts}<w:b/><w:bCs/><w:color w:val="${tokens.typography.headingColor}"/><w:sz w:val="${tokens.typography.heading3HalfPoints}"/><w:szCs w:val="${tokens.typography.heading3HalfPoints}"/>`)}
  ${paragraphStyle("TOCHeading", "TOC Heading", "Heading1", '<w:spacing w:after="160"/><w:jc w:val="left"/>', "")}
  ${paragraphStyle("TOC1", "toc 1", "Normal", '<w:tabs><w:tab w:val="left" w:pos="0"/></w:tabs><w:spacing w:after="60"/>', "")}
  ${paragraphStyle("TOC2", "toc 2", "Normal", '<w:ind w:left="360"/><w:spacing w:after="40"/>', "")}
  ${paragraphStyle("TOC3", "toc 3", "Normal", '<w:ind w:left="720"/><w:spacing w:after="40"/>', "")}
  ${paragraphStyle("CodeBlock", "Code Block", "Normal", '<w:ind w:left="360" w:right="360"/><w:spacing w:before="80" w:after="120" w:line="240" w:lineRule="auto"/><w:shd w:fill="F4F4F4"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="19"/><w:szCs w:val="19"/>')}
  ${paragraphStyle("EquationPlaceholder", "Equation Placeholder", "Normal", '<w:spacing w:before="120" w:after="120"/><w:jc w:val="center"/><w:shd w:fill="FFF8E8"/>', `${fonts}<w:i/><w:iCs/>`)}
  ${paragraphStyle("TableCaption", "Table Caption", "Normal", '<w:keepNext/><w:spacing w:before="80" w:after="80"/><w:jc w:val="center"/>', `${fonts}<w:b/><w:bCs/><w:sz w:val="20"/><w:szCs w:val="20"/>`)}
  ${paragraphStyle("Bibliography", "Bibliography", "Normal", '<w:spacing w:after="80"/>', `${fonts}<w:sz w:val="20"/><w:szCs w:val="20"/>`)}
  ${paragraphStyle("FootnoteText", "footnote text", "Normal", '<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>', `${fonts}<w:sz w:val="18"/><w:szCs w:val="18"/>`)}
  ${paragraphStyle("EndnoteText", "endnote text", "Normal", '<w:spacing w:after="80" w:line="240" w:lineRule="auto"/>', `${fonts}<w:sz w:val="18"/><w:szCs w:val="18"/>`)}
  ${paragraphStyle("Header", "header", "Normal", '<w:spacing w:after="0"/><w:jc w:val="left"/><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="D9E2F3"/></w:pBdr>', `${fonts}<w:color w:val="${tokens.typography.mutedColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/>`)}
  ${paragraphStyle("Footer", "footer", "Normal", '<w:spacing w:after="0"/><w:jc w:val="right"/>', `${fonts}<w:color w:val="${tokens.typography.mutedColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/>`)}
  <w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
  <w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>
  <w:style w:type="character" w:styleId="EndnoteReference"><w:name w:val="endnote reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>
</w:styles>`;
}

type NumberingSequence = { numId: number; start: number; delimiter: "." | ")" };

function numberingXml(sequences: NumberingSequence[]): string {
  const list = ACADEMIC_WORD_STYLE_TOKENS.lists;
  const abstract = (id: number, format: "bullet" | "decimal", text: string) => `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="${list.textIndentAtDxa}"/></w:tabs><w:ind w:left="${list.textIndentAtDxa}" w:hanging="${list.hangingDxa}"/><w:spacing w:after="${list.afterTwips}" w:line="${list.lineTwips}" w:lineRule="auto"/></w:pPr></w:lvl></w:abstractNum>`;
  const instances = sequences.map(({ numId, start, delimiter }) =>
    `<w:num w:numId="${numId}"><w:abstractNumId w:val="${delimiter === ")" ? 3 : 1}"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${start}"/></w:lvlOverride></w:num>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${abstract(0, "bullet", "•")}${abstract(1, "decimal", "%1.")}${abstract(2, "decimal", "[%1]")}${abstract(3, "decimal", "%1)")}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${instances}<w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num></w:numbering>`;
}

function tableXml(block: z.infer<typeof tableBlockSchema>): string {
  const tokens = ACADEMIC_WORD_STYLE_TOKENS.tables;
  const cell = (value: string, width: number, align: "left" | "center" | "right", header: boolean) =>
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? `<w:shd w:fill="${tokens.headerFill}"/>` : ""}</w:tcPr>${paragraph(textRun(value, header ? "<w:b/><w:bCs/>" : ""), "Normal", `<w:jc w:val="${align}"/><w:spacing w:after="40"/>`)}</w:tc>`;
  const grid = block.columns.map((column) => `<w:gridCol w:w="${column.widthDxa}"/>`).join("");
  const header = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${block.columns.map((column) => cell(column.title, column.widthDxa, column.align, true)).join("")}</w:tr>`;
  const rows = block.rows.map((row) => `<w:tr>${row.cells.map((value, index) => {
    const column = block.columns[index];
    if (!column) throw new Error("TABLE_WIDTH_INVARIANT");
    return cell(value, column.widthDxa, column.align, false);
  }).join("")}</w:tr>`).join("");
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${tokens.widthDxa}" w:type="dxa"/><w:tblInd w:w="${tokens.indentDxa}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders><w:top w:val="single" w:sz="4" w:color="${tokens.borderColor}"/><w:left w:val="single" w:sz="4" w:color="${tokens.borderColor}"/><w:bottom w:val="single" w:sz="4" w:color="${tokens.borderColor}"/><w:right w:val="single" w:sz="4" w:color="${tokens.borderColor}"/><w:insideH w:val="single" w:sz="4" w:color="${tokens.borderColor}"/><w:insideV w:val="single" w:sz="4" w:color="${tokens.borderColor}"/></w:tblBorders><w:tblCellMar><w:top w:w="${tokens.cellMarginTopDxa}" w:type="dxa"/><w:start w:w="${tokens.cellMarginStartDxa}" w:type="dxa"/><w:bottom w:w="${tokens.cellMarginBottomDxa}" w:type="dxa"/><w:end w:w="${tokens.cellMarginEndDxa}" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${header}${rows}</w:tbl>`;
}

function notePartXml(kind: "footnote" | "endnote", notes: Note[]): string {
  const root = kind === "footnote" ? "footnotes" : "endnotes";
  const singular = kind;
  const reference = kind === "footnote" ? "footnoteRef" : "endnoteRef";
  const style = kind === "footnote" ? "FootnoteText" : "EndnoteText";
  const separator = kind === "footnote" ? "separator" : "separator";
  const continuation = kind === "footnote" ? "continuationSeparator" : "continuationSeparator";
  const entries = notes.map((note) => `<w:${singular} w:id="${note.id}">${paragraph(`<w:r><w:rPr><w:rStyle w:val="${kind === "footnote" ? "FootnoteReference" : "EndnoteReference"}"/></w:rPr><w:${reference}/></w:r>${textRun(` ${note.text}`)}`, style)}</w:${singular}>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${root} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:${singular} w:type="separator" w:id="-1"><w:p><w:r><w:${separator}/></w:r></w:p></w:${singular}><w:${singular} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:${continuation}/></w:r></w:p></w:${singular}>${entries}</w:${root}>`;
}

function headerXml(title: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${paragraph(textRun(title.slice(0, 120)), "Header")}</w:hdr>`;
}

function footerXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${paragraph(`${textRun("第 ")}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${textRun("1")}<w:r><w:fldChar w:fldCharType="end"/></w:r>${textRun(" 页")}`, "Footer")}</w:ftr>`;
}

function buildDocumentXml(input: ResearchWordExportInput) {
  const references = new Map(input.references.map((reference, index) => [reference.key, index + 1]));
  const footnotes: Note[] = [];
  const endnotes: Note[] = [];
  const numberingSequences: NumberingSequence[] = [];
  const body: string[] = [];
  body.push(paragraph(textRun(input.revision.title), "Title"));
  if (input.revision.subtitle) body.push(paragraph(textRun(input.revision.subtitle), "Subtitle"));
  body.push(paragraph('<w:bookmarkStart w:id="0" w:name="_TOC"/>' + textRun("目录") + '<w:bookmarkEnd w:id="0"/>', "TOCHeading"));
  input.revision.sections.forEach((section, index) => {
    const bookmark = `_H${String(index + 1).padStart(4, "0")}`;
    body.push(paragraph(`<w:hyperlink w:anchor="${bookmark}" w:history="1">${textRun(section.heading, '<w:rStyle w:val="Hyperlink"/>')}</w:hyperlink>`, `TOC${section.level}`));
  });
  if (input.references.length > 0) body.push(paragraph(`<w:hyperlink w:anchor="_REFERENCES" w:history="1">${textRun("参考文献", '<w:rStyle w:val="Hyperlink"/>')}</w:hyperlink>`, "TOC1"));
  body.push(paragraph('<w:r><w:br w:type="page"/></w:r>'));

  input.revision.sections.forEach((section, index) => {
    const bookmarkId = index + 1;
    const bookmark = `_H${String(bookmarkId).padStart(4, "0")}`;
    body.push(paragraph(`<w:bookmarkStart w:id="${bookmarkId}" w:name="${bookmark}"/>${textRun(section.heading)}<w:bookmarkEnd w:id="${bookmarkId}"/>`, `Heading${section.level}`));
    let activeNumberingId: number | null = null;
    for (const block of [section.blocks, ...(section.continuationGroups ?? [])].flat()) {
      if (block.kind === "paragraph") body.push(paragraph(inlineRuns(block.runs, references, footnotes, endnotes)));
      if (block.kind === "bullet_list" || block.kind === "numbered_list") {
        let numId = 1;
        if (block.kind === "numbered_list") {
          // Only storage chunks of the same list share an instance. Every new
          // source list gets an explicit start override, including restarts at 1.
          if (!block.continuePrevious || activeNumberingId === null) {
            activeNumberingId = numberingSequences.length === 0 ? 2 : numberingSequences.length + 3;
            numberingSequences.push({ numId: activeNumberingId, start: block.start ?? 1, delimiter: block.delimiter ?? "." });
          }
          numId = activeNumberingId;
        }
        block.items.forEach((item) => body.push(paragraph(inlineRuns(item.runs, references, footnotes, endnotes), "Normal", `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>`)));
      }
      if (block.kind !== "numbered_list") activeNumberingId = null;
      if (block.kind === "code") {
        const label = block.language ? `${block.language}\n` : "";
        body.push(paragraph(textRun(`${label}${block.code}`), "CodeBlock"));
      }
      if (block.kind === "table") {
        if (block.caption) body.push(paragraph(textRun(block.caption), "TableCaption"));
        body.push(tableXml(block));
      }
      if (block.kind === "equation") {
        const label = block.altText ? `${block.altText}：` : "公式占位：";
        body.push(paragraph(textRun(`${label}${block.latex}`), "EquationPlaceholder"));
      }
    }
  });

  if (input.references.length > 0) {
    const bookmarkId = input.revision.sections.length + 1;
    body.push(paragraph(`<w:bookmarkStart w:id="${bookmarkId}" w:name="_REFERENCES"/>${textRun("参考文献")}<w:bookmarkEnd w:id="${bookmarkId}"/>`, "Heading1"));
    input.references.forEach((reference, index) => {
      const suffix = [reference.doi ? `DOI: ${reference.doi}` : "", reference.url ?? ""].filter(Boolean).join("；");
      const value = suffix ? `${reference.text} ${suffix}` : reference.text;
      body.push(paragraph(`<w:bookmarkStart w:id="${bookmarkId + index + 1}" w:name="_REF${String(index + 1).padStart(4, "0")}"/>${textRun(value)}<w:bookmarkEnd w:id="${bookmarkId + index + 1}"/>`, "Bibliography", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>'));
    });
  }

  const page = ACADEMIC_WORD_STYLE_TOKENS.page;
  const sectionProperties = `<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="${page.widthDxa}" w:h="${page.heightDxa}"/><w:pgMar w:top="${page.marginTopDxa}" w:right="${page.marginRightDxa}" w:bottom="${page.marginBottomDxa}" w:left="${page.marginLeftDxa}" w:header="${page.headerDistanceDxa}" w:footer="${page.footerDistanceDxa}" w:gutter="0"/><w:cols w:space="720"/><w:docGrid w:linePitch="312"/></w:sectPr>`;
  return {
    xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body.join("")}${sectionProperties}</w:body></w:document>`,
    footnotes,
    endnotes,
    numberingSequences
  };
}

function contentTypesXml(hasFootnotes: boolean, hasEndnotes: boolean): string {
  const overrides = [
    ["/word/document.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"],
    ["/word/styles.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"],
    ["/word/numbering.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"],
    ["/word/settings.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"],
    ["/word/header1.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"],
    ["/word/footer1.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
    ...(hasFootnotes ? [["/word/footnotes.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"]] : []),
    ...(hasEndnotes ? [["/word/endnotes.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"]] : [])
  ];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join("")}</Types>`;
}

function rootRelationshipsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDocument" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
}

function documentRelationshipsXml(hasFootnotes: boolean, hasEndnotes: boolean): string {
  const relationships = [
    ["rIdStyles", "styles", "styles.xml"],
    ["rIdNumbering", "numbering", "numbering.xml"],
    ["rIdSettings", "settings", "settings.xml"],
    ["rIdHeader", "header", "header1.xml"],
    ["rIdFooter", "footer", "footer1.xml"],
    ...(hasFootnotes ? [["rIdFootnotes", "footnotes", "footnotes.xml"]] : []),
    ...(hasEndnotes ? [["rIdEndnotes", "endnotes", "endnotes.xml"]] : []),
    ["rIdManifest", "customXml", "../customXml/item1.xml"]
  ];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join("")}</Relationships>`;
}

function corePropertiesXml(title: string, generatedAt: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(title)}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${generatedAt}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${generatedAt}</dcterms:modified></cp:coreProperties>`;
}

function embeddedManifestXml(core: Omit<ResearchWordExportManifest, "packageSha256" | "parts">): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><researchExportManifest xmlns="urn:university-library:research-word-export:v1"><json>${xmlEscape(canonicalJson(core))}</json></researchExportManifest>`;
}

function settingsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:footnotePr><w:numFmt w:val="decimal"/><w:numRestart w:val="continuous"/></w:footnotePr><w:endnotePr><w:numFmt w:val="lowerRoman"/><w:numRestart w:val="continuous"/></w:endnotePr></w:settings>`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC32_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { date: number; time: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  return {
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2)
  };
}

function assertZipPart(part: ZipPart, seen: Set<string>) {
  if (!part.path || part.path.startsWith("/") || part.path.includes("\\") || part.path.split("/").some((segment) => segment === ".." || segment === "")) {
    throw new Error("UNSAFE_ZIP_PART_PATH");
  }
  if (seen.has(part.path)) throw new Error("DUPLICATE_ZIP_PART");
  if (part.bytes.length > MAX_ZIP_PART_BYTES) throw new Error("ZIP_PART_TOO_LARGE");
  seen.add(part.path);
}

function createDeterministicZip(parts: ZipPart[], timestamp: Date): Buffer {
  if (parts.length > MAX_ZIP_PARTS) throw new Error("ZIP_PART_COUNT_EXCEEDED");
  if (!Number.isFinite(timestamp.getTime())) throw new Error("INVALID_GENERATED_AT");
  const seen = new Set<string>();
  let offset = 0;
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const dos = dosDateTime(timestamp);
  for (const part of parts) {
    assertZipPart(part, seen);
    const name = Buffer.from(part.path, "utf8");
    const checksum = crc32(part.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dos.time, 10);
    local.writeUInt16LE(dos.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(part.bytes.length, 18);
    local.writeUInt32LE(part.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, part.bytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dos.time, 12);
    central.writeUInt16LE(dos.date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(part.bytes.length, 20);
    central.writeUInt32LE(part.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + part.bytes.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  const result = Buffer.concat([...localParts, central, end]);
  if (result.length > MAX_ZIP_BYTES) throw new Error("ZIP_PACKAGE_TOO_LARGE");
  return result;
}

export function generateResearchWordExport(
  rawInput: ResearchWordExportInput,
  dependencies: Partial<ResearchWordExportDependencies> = {}
): ResearchWordExportResult {
  const input = researchWordExportInputSchema.parse(rawInput);
  const now = dependencies.now ?? defaultDependencies.now;
  const uuid = dependencies.uuid ?? defaultDependencies.uuid;
  const generatedAtDate = now();
  const generatedAt = generatedAtDate.toISOString();
  const exportId = z.string().uuid().parse(uuid());
  const semanticContentHash = sha256(canonicalJson({ revision: input.revision, references: input.references }));
  const document = buildDocumentXml(input);
  const manifestCore: Omit<ResearchWordExportManifest, "packageSha256" | "parts"> = {
    schemaVersion: RESEARCH_WORD_EXPORT_SCHEMA_VERSION,
    generatorVersion: RESEARCH_WORD_EXPORT_GENERATOR_VERSION,
    styleTokenVersion: ACADEMIC_WORD_STYLE_TOKENS.version,
    equationPolicy: RESEARCH_WORD_EQUATION_POLICY,
    exportId,
    generatedAt,
    revision: {
      projectPublicId: input.revision.projectPublicId,
      manuscriptPublicId: input.revision.manuscriptPublicId,
      revisionPublicId: input.revision.revisionPublicId,
      revisionNumber: input.revision.revisionNumber,
      revisionContentHash: input.revision.revisionContentHash
    },
    semanticContentHash,
    provenance: input.provenance,
    privacy: {
      creatorRemoved: true,
      lastModifiedByRemoved: true,
      customPropertiesRemoved: true,
      revisionSessionIdsRemoved: true
    }
  };

  const stringPart = (path: string, value: string): ZipPart => ({ path, bytes: Buffer.from(value, "utf8") });
  const parts: ZipPart[] = [
    stringPart("[Content_Types].xml", contentTypesXml(document.footnotes.length > 0, document.endnotes.length > 0)),
    stringPart("_rels/.rels", rootRelationshipsXml()),
    stringPart("docProps/core.xml", corePropertiesXml(input.revision.title, generatedAt)),
    stringPart("word/document.xml", document.xml),
    stringPart("word/styles.xml", stylesXml()),
    stringPart("word/numbering.xml", numberingXml(document.numberingSequences)),
    stringPart("word/settings.xml", settingsXml()),
    stringPart("word/header1.xml", headerXml(input.revision.title)),
    stringPart("word/footer1.xml", footerXml()),
    ...(document.footnotes.length ? [stringPart("word/footnotes.xml", notePartXml("footnote", document.footnotes))] : []),
    ...(document.endnotes.length ? [stringPart("word/endnotes.xml", notePartXml("endnote", document.endnotes))] : []),
    stringPart("word/_rels/document.xml.rels", documentRelationshipsXml(document.footnotes.length > 0, document.endnotes.length > 0)),
    stringPart("customXml/item1.xml", embeddedManifestXml(manifestCore))
  ];
  const bytes = createDeterministicZip(parts, generatedAtDate);
  const packageSha256 = sha256(bytes);
  const manifest: ResearchWordExportManifest = {
    ...manifestCore,
    packageSha256,
    parts: parts.map((part) => ({ path: part.path, bytes: part.bytes.length, sha256: sha256(part.bytes) }))
  };
  return {
    bytes,
    mediaType: RESEARCH_WORD_MEDIA_TYPE,
    filename: `research-manuscript-r${input.revision.revisionNumber}.docx`,
    sha256: packageSha256,
    manifest
  };
}
