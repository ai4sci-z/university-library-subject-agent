import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { eq, or, sql } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { env } from "../src/env.js";
import { experts, localUsers, users } from "../src/db/schema.js";

// 负责人验收测试账号引导（幂等）。默认账号与本地验收约定一致：
// user（用户）/ expert（专家）/ admin（管理员），密码 121212。
// 可通过 TEST_* 环境变量覆盖；脚本必须由负责人显式执行，部署过程不会静默创建弱口令。
// 这些账号属于测试数据，正式上线随《上线准备清单》改密或清理。
const scryptAsync = promisify(scrypt);
export const DEFAULT_TEST_ACCOUNT_PASSWORD = "121212";

class TestAccountBootstrapError extends Error {}

type TestAccountRole = "user" | "expert" | "admin";
type TestAccount = {
  username: string;
  displayName: string;
  email: string;
  role: TestAccountRole;
};
type LocalAccountState = TestAccount & {
  passwordHash: string;
  status: "pending_verification" | "active" | "temporarily_locked" | "disabled";
  failedLoginCount: number;
  lastFailedLoginAt: Date | null;
  lockedUntil: Date | null;
  mustChangePassword: boolean;
};

export function assertLocalOnly(nodeEnv = env.NODE_ENV) {
  if (nodeEnv === "production") {
    throw new TestAccountBootstrapError("测试账号引导只允许本地/测试环境执行，生产环境拒绝创建弱口令账号。");
  }
}

export function testAccounts(environment: NodeJS.ProcessEnv = process.env): TestAccount[] {
  return [
    { username: environment.TEST_USER_USERNAME ?? "user", displayName: "测试用户", email: "user@test.cn", role: "user" },
    { username: environment.TEST_EXPERT_USERNAME ?? "expert", displayName: "测试专家", email: "expert@test.cn", role: "expert" },
    { username: environment.TEST_ADMIN_USERNAME ?? "admin", displayName: "测试管理员", email: "admin@test.cn", role: "admin" }
  ];
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${((await scryptAsync(password, salt, 64)) as Buffer).toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string) {
  const [salt, encoded, extra] = stored.split(":");
  if (extra || !/^[a-f0-9]{32}$/i.test(salt ?? "") || !/^[a-f0-9]{128}$/i.test(encoded ?? "")) return false;
  const expected = Buffer.from(encoded, "hex");
  const actual = (await scryptAsync(password, salt, expected.length)) as Buffer;
  return timingSafeEqual(expected, actual);
}

export async function localAccountNeedsRefresh(existing: LocalAccountState, account: TestAccount, password: string) {
  return existing.username !== account.username
    || existing.displayName !== account.displayName
    || existing.email !== account.email
    || existing.role !== account.role
    || existing.status !== "active"
    || existing.failedLoginCount !== 0
    || existing.lastFailedLoginAt !== null
    || existing.lockedUntil !== null
    || existing.mustChangePassword
    || !(await verifyPassword(password, existing.passwordHash));
}

async function main() {
  assertLocalOnly();
  const password = process.env.TEST_ACCOUNT_PASSWORD ?? DEFAULT_TEST_ACCOUNT_PASSWORD;
  if (password.length < 6) throw new TestAccountBootstrapError("TEST_ACCOUNT_PASSWORD 至少 6 位");
  const accounts = testAccounts();
  const duplicate = accounts.find((account, index) => accounts.findIndex(
    (item) => item.username.toLocaleLowerCase() === account.username.toLocaleLowerCase()
  ) !== index);
  if (duplicate) throw new TestAccountBootstrapError(`测试账号用户名重复：${duplicate.username}`);

  for (const account of accounts) {
    const localAccountSelection = {
      id: localUsers.id,
      userId: localUsers.userId,
      username: localUsers.username,
      displayName: localUsers.displayName,
      email: localUsers.email,
      role: localUsers.role,
      passwordHash: localUsers.passwordHash,
      status: localUsers.status,
      failedLoginCount: localUsers.failedLoginCount,
      lastFailedLoginAt: localUsers.lastFailedLoginAt,
      lockedUntil: localUsers.lockedUntil,
      mustChangePassword: localUsers.mustChangePassword
    };
    const candidates = await db.select(localAccountSelection)
      .from(localUsers)
      .where(or(eq(localUsers.username, account.username), eq(localUsers.email, account.email)))
      .limit(2);
    if (candidates.length > 1) {
      throw new TestAccountBootstrapError(`测试账号用户名与邮箱分别被不同记录占用：${account.username}`);
    }
    let existing = candidates[0];
    const [emailOwner] = await db.select({ id: users.id }).from(users).where(eq(users.email, account.email)).limit(1);
    if (!existing && emailOwner) {
      const [boundAccount] = await db.select(localAccountSelection)
        .from(localUsers).where(eq(localUsers.userId, emailOwner.id)).limit(1);
      existing = boundAccount;
    }
    let userId = existing?.userId ?? emailOwner?.id;
    if (existing && emailOwner && existing.userId !== emailOwner.id) {
      throw new TestAccountBootstrapError(`测试账号邮箱已绑定到其他用户主体：${account.email}`);
    }
    if (!userId) {
      const [result] = await db.insert(users).values({ name: account.displayName, email: account.email, role: account.role });
      userId = Number(result.insertId);
    }
    await db.update(users).set({ name: account.displayName, email: account.email, role: account.role }).where(eq(users.id, userId));

    if (existing) {
      if (await localAccountNeedsRefresh(existing, account, password)) {
        const passwordMatches = await verifyPassword(password, existing.passwordHash);
        await db.update(localUsers).set({
          username: account.username,
          email: account.email,
          ...(passwordMatches ? {} : { passwordHash: await hashPassword(password) }),
          role: account.role,
          displayName: account.displayName,
          status: "active",
          failedLoginCount: 0,
          lastFailedLoginAt: null,
          lockedUntil: null,
          mustChangePassword: false,
          sessionVersion: sql`${localUsers.sessionVersion} + 1`
        }).where(eq(localUsers.id, existing.id));
      }
    } else {
      await db.insert(localUsers).values({
        userId,
        username: account.username,
        displayName: account.displayName,
        email: account.email,
        role: account.role,
        passwordHash: await hashPassword(password),
        status: "active"
      });
    }
    if (account.role === "expert") {
      const [profile] = await db.select({ id: experts.id }).from(experts).where(eq(experts.userId, userId)).limit(1);
      if (profile) {
        // 专家工作台的授权条件是账号角色、档案启用、档案已核验三者同时成立。
        // 验收夹具必须显式恢复完整条件，不能依赖数据库里上一次撤权测试留下的状态。
        await db.update(experts).set({
          name: account.displayName,
          isActive: true,
          verified: true
        }).where(eq(experts.id, profile.id));
      } else {
        await db.insert(experts).values({
          userId,
          name: account.displayName,
          title: "测试专家（验收用）",
          institution: "本校图书馆",
          subject: "交叉学科",
          bio: "负责人验收测试档案，上线前清理。",
          researchAreas: ["平台验收"],
          isActive: true,
          verified: true
        });
      }
    }
    console.log(`✓ ${account.username}（${account.role}）就绪`);
  }
  await pool.end();
}

const isDirectExecution = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch(async (error) => {
    console.error(error instanceof TestAccountBootstrapError
      ? error.message
      : "测试账号引导失败，请检查数据库状态（详细错误未输出）。");
    await pool.end();
    process.exit(1);
  });
}
