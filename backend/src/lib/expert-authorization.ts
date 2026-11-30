import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { experts } from "../db/schema.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * 专家工作台的权威身份条件。role=expert 只代表账号被授予过角色，只有仍绑定、
 * 仍展示且仍通过核验的专家档案，才能读取或写入专家私域数据。
 */
export function activeVerifiedExpertIdentityWhere(userId: number) {
  return and(
    eq(experts.userId, userId),
    eq(experts.isActive, true),
    eq(experts.verified, true)
  );
}

/** 在写事务内锁住身份行，使“撤权”和专家写入按同一档案线性化。 */
export async function lockActiveVerifiedExpertIdentity(tx: Transaction, userId: number) {
  const [expert] = await tx.select({ id: experts.id, userId: experts.userId })
    .from(experts)
    .where(activeVerifiedExpertIdentityWhere(userId))
    .for("update")
    .limit(1);
  return expert ?? null;
}
