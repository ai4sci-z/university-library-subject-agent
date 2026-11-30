import { createHash } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { getHonoRequestContext } from "../hono-access.js";
import { LocalResearchObjectStore } from "../lib/research-object-store.js";
import { auditAuthorizedWordDownload, resolveAuthorizedWordDownload } from "../lib/research-word-store.js";

const querySchema = z.object({ projectId: z.coerce.number().int().positive() }).strict();
const paramsSchema = z.object({ versionPublicId: z.string().uuid() }).strict();

function disposition(filename: string): string {
  const safe = filename.replace(/[\r\n"\\/]/g, "_").slice(0, 180) || "research-paper.docx";
  return `attachment; filename="research-paper.docx"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

type WordDownloadResolver = typeof resolveAuthorizedWordDownload;

export interface ResearchWordDownloadDependencies {
  objectStore?: Pick<LocalResearchObjectStore, "read">;
  resolveDownload?: WordDownloadResolver;
  authorizeAndAudit?: typeof auditAuthorizedWordDownload;
}

export function createDownloadResearchWordArtifact(dependencies: ResearchWordDownloadDependencies = {}) {
  const objectStore = dependencies.objectStore ?? new LocalResearchObjectStore();
  const resolveDownload = dependencies.resolveDownload ?? resolveAuthorizedWordDownload;
  const authorizeAndAudit = dependencies.authorizeAndAudit ?? auditAuthorizedWordDownload;
  return async function downloadResearchWordArtifactHandler(c: Context) {
    // Hono otherwise invokes GET for HEAD and discards the body after recording a download.
    if (c.req.method !== "GET") {
      c.header("Allow", "GET");
      return c.json({ ok: false, message: "下载仅支持 GET 请求" }, 405);
    }
    const ctx = await getHonoRequestContext(c);
    if (!ctx.user) return c.json({ ok: false, message: "需要登录后访问" }, 401);
    const query = querySchema.safeParse({ projectId: c.req.query("projectId") });
    const params = paramsSchema.safeParse({ versionPublicId: c.req.param("versionPublicId") });
    if (!query.success || !params.success) return c.json({ ok: false, message: "Word 产物不存在" }, 404);
    const request = {
      projectId: query.data.projectId, versionPublicId: params.data.versionPublicId, userId: ctx.user.id
    };
    c.header("Cache-Control", "private, no-store");
    try {
      const resolved = await resolveDownload(request);
      if (!resolved) return c.json({ ok: false, message: "Word 产物不存在" }, 404);
      const audit = { ...request, expected: resolved, actor: ctx.user, auditContext: ctx };
      let bytes: Buffer;
      try {
        bytes = await objectStore.read(resolved.objectKey);
      } catch {
        const allowed = await authorizeAndAudit({ ...audit, outcome: "failure", reason: "object_unavailable" });
        return allowed ? c.json({ ok: false, message: "Word 产物暂不可下载" }, 503)
          : c.json({ ok: false, message: "Word 产物不存在" }, 404);
      }
      if (bytes.length !== resolved.byteSize || createHash("sha256").update(bytes).digest("hex") !== resolved.sha256) {
        const allowed = await authorizeAndAudit({ ...audit, outcome: "failure", reason: "integrity_mismatch" });
        return allowed ? c.json({ ok: false, message: "Word 产物暂不可下载" }, 409)
          : c.json({ ok: false, message: "Word 产物不存在" }, 404);
      }
      if (!await authorizeAndAudit(audit)) return c.json({ ok: false, message: "Word 产物不存在" }, 404);
      c.header("Content-Type", resolved.mimeType);
      c.header("Content-Length", String(bytes.length));
      c.header("Content-Disposition", disposition(resolved.filename));
      return c.body(new Uint8Array(bytes));
    } catch {
      return c.json({ ok: false, message: "Word 产物暂不可下载" }, 503);
    }
  };
}

export const downloadResearchWordArtifact = createDownloadResearchWordArtifact();
