import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { auditLogs, graphBuilds } from "../db/schema.js";
import type { Context } from "../trpc.js";
import { buildAuditRecord, writeAudit } from "./audit.js";
import { assertGraphExportVersion, type GraphExportDeclaration } from "./graph-export-policy.js";

export async function recordGraphExportDeclaration(input: GraphExportDeclaration, ctx: Context) {
  const audit = {
    actor: ctx.user, actorRole: ctx.user ? undefined : "anonymous" as const, context: ctx,
    action: "graph.export.client_declared", targetType: "graph_export", targetId: input.graphVersion,
    after: { kind: input.kind, format: input.format, graphVersion: input.graphVersion,
      nodeCount: input.nodeCount, edgeCount: input.edgeCount, evidenceCount: input.evidenceCount,
      sha256: input.sha256, digestUnavailable: input.digestUnavailable,
      semantics: "client_export_intent", verification: "version_and_count_bounds_only" }
  };
  try {
    await db.transaction(async (tx) => {
      // Lock only this indexed build row, so activation cannot retire it before the audit commits.
      const [build] = await tx.select({ version: graphBuilds.version, status: graphBuilds.status,
        nodeCount: graphBuilds.nodeCount, edgeCount: graphBuilds.edgeCount })
        .from(graphBuilds).where(eq(graphBuilds.version, input.graphVersion)).for("share").limit(1);
      assertGraphExportVersion(input, build);
      await tx.insert(auditLogs).values(buildAuditRecord(audit));
    });
    return { recorded: true as const, semantics: "client_export_intent" as const,
      contentVerified: false as const, graphVersion: input.graphVersion };
  } catch (error) {
    const safe = error instanceof TRPCError ? error : new TRPCError({
      code: "INTERNAL_SERVER_ERROR", message: "导出审计记录失败，请稍后重试。"
    });
    await writeAudit({ ...audit, outcome: "failure", reason: safe.code }).catch(() => undefined);
    throw safe;
  }
}
