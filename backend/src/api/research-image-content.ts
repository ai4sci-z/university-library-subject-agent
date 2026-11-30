import { createHash } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { getHonoRequestContext } from "../hono-access.js";
import {
  findResearchImagePageByPublicId,
  LocalResearchImageObjectStore,
  ResearchImageStoreError
} from "../lib/research-image-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";

const querySchema = z.object({ projectId: z.coerce.number().int().positive() }).strict();
const pageIdSchema = z.string().uuid();

export interface ResearchImageContentDependencies {
  objectStore?: LocalResearchImageObjectStore;
}

export function createDownloadResearchImagePage(dependencies: ResearchImageContentDependencies = {}) {
  const objectStore = dependencies.objectStore ?? new LocalResearchImageObjectStore();
  return async function downloadResearchImagePageHandler(c: Context) {
    const ctx = await getHonoRequestContext(c);
    if (!ctx.user) return c.json({ ok: false, message: "需要登录后访问" }, 401);
    const url = new URL(c.req.url);
    const queryKeys = [...url.searchParams.keys()];
    const parsedQuery = queryKeys.length === 1 && queryKeys[0] === "projectId"
      ? querySchema.safeParse(Object.fromEntries(url.searchParams.entries())) : null;
    const parsedPageId = pageIdSchema.safeParse(c.req.param("pagePublicId"));
    if (!parsedQuery?.success || !parsedPageId.success) {
      return c.json({ ok: false, message: "图片内容请求不合法" }, 400);
    }
    try {
      await requireProjectAccess(parsedQuery.data.projectId, ctx.user.id, "read");
      const lineage = await findResearchImagePageByPublicId(parsedQuery.data.projectId, parsedPageId.data);
      if (!lineage || lineage.attachment.status !== "ready" || lineage.page.status !== "ready"
        || lineage.attachment.revokedAt || lineage.page.revokedAt) {
        return c.json({ ok: false, message: "图片内容不存在" }, 404);
      }
      const bytes = await objectStore.read(lineage.page.storageKey);
      if (bytes.length !== lineage.page.byteSize
        || createHash("sha256").update(bytes).digest("hex") !== lineage.page.attachmentSha256
        || !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return c.json({ ok: false, message: "图片内容暂时不可用" }, 409);
      }
      // 对象读取后、发送首字节前再次检查成员关系，避免撤权与慢磁盘读取之间的 TOCTOU 泄漏。
      await requireProjectAccess(parsedQuery.data.projectId, ctx.user.id, "read");
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(bytes.length),
          "content-disposition": `inline; filename="research-image-${lineage.page.publicId}.png"`,
          "cache-control": "private, no-store, max-age=0",
          pragma: "no-cache",
          "x-content-type-options": "nosniff"
        }
      });
    } catch (error) {
      const code = typeof error === "object" && error !== null ? String((error as { code?: unknown }).code ?? "") : "";
      if (code === "NOT_FOUND") return c.json({ ok: false, message: "图片内容不存在" }, 404);
      if (error instanceof ResearchImageStoreError && error.category === "not_found") {
        return c.json({ ok: false, message: "图片内容不存在" }, 404);
      }
      throw error;
    }
  };
}

export const downloadResearchImagePage = createDownloadResearchImagePage();
