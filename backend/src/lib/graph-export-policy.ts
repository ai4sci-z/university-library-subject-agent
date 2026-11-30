import { TRPCError } from "@trpc/server";
import { z } from "zod";

// This describes a browser's intended file, never server-verified file contents or delivery.
export const graphExportDeclarationSchema = z.object({
  kind: z.enum(["visible-subgraph", "visible-relations", "search-evidence"]),
  format: z.enum(["json", "csv"]),
  graphVersion: z.number().int().positive().max(2_147_483_647),
  nodeCount: z.number().int().min(0).max(10_000),
  edgeCount: z.number().int().min(0).max(100_000),
  // buildGraphRagContext admits at most 16 items; retrieveGraphContext returns only those admitted.
  evidenceCount: z.number().int().min(0).max(16),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  digestUnavailable: z.boolean()
}).strict().superRefine((value, context) => {
  const valid = value.kind === "visible-subgraph"
    ? value.format === "json" && value.nodeCount > 0 && value.evidenceCount === 0
    : value.kind === "visible-relations"
      ? value.format === "csv" && value.nodeCount === 0 && value.edgeCount > 0 && value.evidenceCount === 0
      : value.nodeCount === 0 && value.edgeCount === 0 && value.evidenceCount > 0;
  if (!valid) context.addIssue({ code: "custom", message: "导出类型、格式与数量不匹配" });
  if (value.digestUnavailable !== (value.sha256 === null)) {
    context.addIssue({ code: "custom", path: ["sha256"], message: "导出摘要与可用性标记不匹配" });
  }
});

export type GraphExportDeclaration = z.infer<typeof graphExportDeclarationSchema>;

export function assertGraphExportVersion(input: GraphExportDeclaration, build: {
  version: number; status: string; nodeCount: number; edgeCount: number;
} | undefined): void {
  if (!build || build.status !== "active" || build.version !== input.graphVersion) {
    throw new TRPCError({ code: "CONFLICT", message: "图谱版本已变化，请刷新图谱或重新检索后导出。" });
  }
  // Community evidence cannot exceed the number of nodes. Use build counters, not full graph reads.
  if (input.nodeCount > build.nodeCount || input.edgeCount > build.edgeCount
    || input.evidenceCount > build.nodeCount * 2 + build.edgeCount) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "导出数量超出图谱版本范围，请重新加载后导出。" });
  }
}
