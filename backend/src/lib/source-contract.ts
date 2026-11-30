import { createHash } from "node:crypto";
import { z } from "zod";

export const platformSourceType = z.enum(["resource", "expert", "journal", "event", "news"]);
export const citationSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("knowledge"), documentId: z.number().int().positive().safe(), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ kind: z.literal("platform"), nodeType: platformSourceType, entityId: z.string().regex(/^[1-9]\d{0,14}$/) }).strict()
]);
export type CitationSource = z.infer<typeof citationSourceSchema>;
export const sourceIdInput = z.object({ sourceId: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const sourceDigest = (content: string) => createHash("sha256").update(content).digest("hex");
export const sourceId = (source: CitationSource) => sourceDigest(JSON.stringify(citationSourceSchema.parse(source)));

export function knowledgeCitation(chunk: { documentId: number; documentTitle: string; content: string }) {
  return { documentId: chunk.documentId, title: chunk.documentTitle,
    source: { kind: "knowledge", documentId: chunk.documentId, digest: sourceDigest(chunk.content) } as CitationSource };
}

export function sourceDetailPath(nodeType: string, entityId: string): string | undefined {
  const parsed = citationSourceSchema.safeParse({ kind: "platform", nodeType, entityId });
  if (!parsed.success || parsed.data.kind !== "platform") return undefined;
  // Keep the unified-search contract: all subject_databases types use the existing byId-backed journal route.
  const paths = { resource: "resources/db-resource", expert: "experts/db-expert", journal: "journals/db-journal", event: "events/db-event", news: "frontier/db-frontier" };
  return `/${paths[parsed.data.nodeType]}-${entityId}`;
}
