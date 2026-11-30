import { inArray } from "drizzle-orm";
import { db } from "../../src/db/client.ts";
import { users } from "../../src/db/schema.ts";

/** 为启用真实用户外键的科研集成测试建立最小身份行，不创建可登录凭证。 */
export async function seedResearchTestUsers(entries: readonly { id: number; name?: string }[]) {
  if (!entries.length) return;
  await db.insert(users).values(entries.map(({ id, name }) => ({
    id,
    name: name ?? `科研测试用户-${id}`,
    email: `research-fixture-${id}@example.invalid`,
    role: "user" as const
  })));
}

export async function removeResearchTestUsers(ids: readonly number[]) {
  if (ids.length) await db.delete(users).where(inArray(users.id, [...ids]));
}
