import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { localUsers, users } from "../src/db/schema.js";

// 创建或重设管理员账号。正式上线前必须执行一次，用来替换种子数据里的默认管理员。
// 用法：
//   ADMIN_USER=校方账号 ADMIN_PASSWORD=你的密码 npm run admin:create
// 已存在同名账号时只更新密码与角色，不会重复建号。

const scryptAsync = promisify(scrypt);

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${((await scryptAsync(password, salt, 64)) as Buffer).toString("hex")}`;
}

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

async function main() {
  const username = (process.env.ADMIN_USER ?? "").trim();
  const password = process.env.ADMIN_PASSWORD ?? "";
  const displayName = (process.env.ADMIN_NAME ?? "系统管理员").trim();

  if (!username) fail("请提供 ADMIN_USER（登录账号）。");
  if (password.length < 10) fail("密码至少 10 位，请提供更长的 ADMIN_PASSWORD。");
  if (/^(\d)\1+$/.test(password) || password === "12345678901") fail("密码过于简单，请换一个。");

  const email = process.env.ADMIN_EMAIL?.trim() || `${username}@admin.local`;
  const passwordHash = await hashPassword(password);

  const [existingUser] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  let userId = existingUser?.id;
  if (!userId) {
    await db.insert(users).values({ name: displayName, email, role: "admin" });
    const [created] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    userId = created?.id;
  } else {
    await db.update(users).set({ name: displayName, role: "admin" }).where(eq(users.id, userId));
  }

  const [existingLocal] = await db.select().from(localUsers).where(eq(localUsers.username, username)).limit(1);
  if (existingLocal) {
    await db.update(localUsers)
      .set({ passwordHash, role: "admin", displayName, userId })
      .where(eq(localUsers.id, existingLocal.id));
    console.log(`✓ 已重设管理员「${username}」的密码。`);
  } else {
    await db.insert(localUsers).values({ username, passwordHash, displayName, email, role: "admin", userId });
    console.log(`✓ 已创建管理员「${username}」。`);
  }

  console.log("  请立即用这个账号登录后台，并妥善保管密码。");
  await pool.end();
}

main().catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
