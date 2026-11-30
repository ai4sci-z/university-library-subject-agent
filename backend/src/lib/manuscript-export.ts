import { TRPCError } from "@trpc/server";
import { manuscriptContentHash, type NormalizedManuscriptSection } from "./manuscript-sections.js";

export function serializeManuscriptRevision(input: {
  projectId: number;
  manuscriptId: number;
  revisionId: number;
  revisionNo: number;
  contentHash: string;
  title: string;
  sections: NormalizedManuscriptSection[];
  format: "txt" | "json";
}) {
  // Export the saved strings verbatim; input normalization would change revision identity.
  const sections = [...input.sections].sort((a, b) => a.sortOrder - b.sortOrder)
    .map(({ sectionKey, heading, level, sortOrder, content, contentHash }) => ({
      sectionKey, heading, level, sortOrder, content, contentHash
    }));
  const characterCount = sections.reduce((sum, section) => sum + section.heading.length + section.content.length, 0);
  if (characterCount > 500_000) {
    throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "文稿版本超过 50 万字符，无法完整导出" });
  }
  if (!sections.length || manuscriptContentHash(sections) !== input.contentHash) {
    throw new TRPCError({ code: "CONFLICT", message: "文稿版本完整性校验失败，请刷新后重试" });
  }
  const identity = {
    projectId: input.projectId, manuscriptId: input.manuscriptId,
    revisionId: input.revisionId, revisionNo: input.revisionNo, contentHash: input.contentHash
  };
  const content = input.format === "json"
    ? JSON.stringify({ schemaVersion: "manuscript-revision-export-v1", ...identity, title: input.title, sections }, null, 2)
    : `${input.title}\nProject: ${input.projectId}\nManuscript: ${input.manuscriptId}\nRevision: ${input.revisionId} (v${input.revisionNo})\nSHA-256: ${input.contentHash}\n\n`
      + sections.map(section => `${section.heading}\n\n${section.content}`).join("\n\n");
  return {
    ...identity, format: input.format, sectionCount: sections.length, characterCount,
    fileName: `manuscript-${input.manuscriptId}-revision-${input.revisionId}-v${input.revisionNo}.${input.format}`,
    mimeType: input.format === "json" ? "application/json;charset=utf-8" : "text/plain;charset=utf-8",
    content
  };
}
