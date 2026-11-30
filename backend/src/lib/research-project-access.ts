import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { projectMembers, researchProjects } from "../db/schema.js";

export type ProjectRole = "owner" | "editor" | "reviewer" | "viewer";
export type ProjectCapability = "read" | "write" | "manage";

const ROLE_CAPABILITIES: Record<ProjectRole, ReadonlySet<ProjectCapability>> = {
  owner: new Set(["read", "write", "manage"]),
  editor: new Set(["read", "write"]),
  reviewer: new Set(["read"]),
  viewer: new Set(["read"])
};

function asProjectRole(value: string): ProjectRole | null {
  return value === "owner" || value === "editor" || value === "reviewer" || value === "viewer" ? value : null;
}

/** Call before other transaction reads/locks so revocation and writes share project -> member order. */
export async function lockProjectWriter(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0], projectId: number, userId: number
) {
  const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
    .where(eq(researchProjects.id, projectId)).for("update").limit(1);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .for("update").limit(1);
  const role = member ? asProjectRole(member.role) : null;
  if (!role) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
  if (!ROLE_CAPABILITIES[role].has("write")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
  }
  if (project.status === "archived") {
    throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
  }
}

/**
 * 项目 ACL 预检查；写事务还须在加锁后复核。管理员不会绕过私有项目成员关系。非成员统一返回 NOT_FOUND，
 * 避免通过递增 ID 枚举其他用户的论文项目；已经是成员但能力不足则返回 FORBIDDEN，
 * 让协作者能分辨“项目不存在”和“当前角色不可执行此操作”。
 */
export async function requireProjectAccess(
  projectId: number,
  userId: number,
  capability: ProjectCapability,
  options: { allowArchived?: boolean } = {}
) {
  const [row] = await db
    .select({ project: researchProjects, memberRole: projectMembers.role })
    .from(researchProjects)
    .innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchProjects.id),
      eq(projectMembers.userId, userId)
    ))
    .where(eq(researchProjects.id, projectId))
    .limit(1);
  const role = row ? asProjectRole(row.memberRole) : null;
  if (!row || !role) {
    throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
  }
  if (!ROLE_CAPABILITIES[role].has(capability)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
  }
  if (!options.allowArchived && capability !== "read" && row.project.status === "archived") {
    throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
  }
  return { project: row.project, role };
}
