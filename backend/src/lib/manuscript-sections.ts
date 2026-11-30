import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

export const manuscriptSectionInputSchema = z.object({
  sectionKey: z.string().trim().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  heading: z.string().trim().min(1).max(255),
  level: z.number().int().min(1).max(6).default(1),
  content: z.string().max(60_000)
});

export type NormalizedManuscriptSection = {
  sectionKey: string;
  heading: string;
  level: number;
  sortOrder: number;
  content: string;
  contentHash: string;
};

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeManuscriptSections(
  input: z.infer<typeof manuscriptSectionInputSchema>[]
): NormalizedManuscriptSection[] {
  const keys = new Set<string>();
  const sections = input.map((section, sortOrder) => {
    const sectionKey = section.sectionKey || randomUUID();
    if (keys.has(sectionKey)) throw new TRPCError({ code: "BAD_REQUEST", message: "同一版本不能包含重复章节" });
    keys.add(sectionKey);
    const content = section.content.replace(/\r\n?/g, "\n");
    return {
      sectionKey,
      heading: section.heading.trim(),
      level: section.level,
      sortOrder,
      content,
      contentHash: sha256(content)
    };
  });
  const total = sections.reduce((sum, section) => sum + section.heading.length + section.content.length, 0);
  if (total > 500_000) throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "单次文稿版本不能超过 50 万字符" });
  return sections;
}

export function manuscriptContentHash(sections: NormalizedManuscriptSection[]): string {
  return sha256(JSON.stringify(sections.map(({ sectionKey, heading, level, sortOrder, content }) => ({
    sectionKey, heading, level, sortOrder, content
  }))));
}

type ComparableSection = Pick<NormalizedManuscriptSection, "sectionKey" | "heading" | "level" | "sortOrder" | "content" | "contentHash">;

export function manuscriptDiff(base: ComparableSection[], proposed: ComparableSection[]) {
  const baseByKey = new Map(base.map((section) => [section.sectionKey, section]));
  const proposedByKey = new Map(proposed.map((section) => [section.sectionKey, section]));
  const keys = [...new Set([...base.map((section) => section.sectionKey), ...proposed.map((section) => section.sectionKey)])];
  const sections = keys.map((sectionKey) => {
    const before = baseByKey.get(sectionKey) ?? null;
    const after = proposedByKey.get(sectionKey) ?? null;
    const kind = !before ? "added" : !after ? "removed" :
      before.heading !== after.heading || before.level !== after.level || before.contentHash !== after.contentHash ? "modified" :
        before.sortOrder !== after.sortOrder ? "moved" : "unchanged";
    return {
      sectionKey,
      kind,
      before: before ? { heading: before.heading, level: before.level, sortOrder: before.sortOrder, content: before.content, contentHash: before.contentHash } : null,
      after: after ? { heading: after.heading, level: after.level, sortOrder: after.sortOrder, content: after.content, contentHash: after.contentHash } : null
    };
  });
  const count = (kind: string) => sections.filter((section) => section.kind === kind).length;
  const oldChars = base.reduce((sum, section) => sum + section.content.length, 0);
  const newChars = proposed.reduce((sum, section) => sum + section.content.length, 0);
  return {
    summary: {
      totalSections: sections.length,
      changedSections: sections.filter((section) => section.kind !== "unchanged").length,
      added: count("added"),
      removed: count("removed"),
      modified: count("modified"),
      moved: count("moved"),
      oldChars,
      newChars,
      charDelta: newChars - oldChars
    },
    sections
  };
}
