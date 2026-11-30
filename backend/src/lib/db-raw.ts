// 少数无法用 ORM 查询构造器表达的只读统计 SQL，集中在这一个文件里。
//
// 工程铁律是「API 层只用 Drizzle ORM，不出现 db.execute」——防的是业务代码里
// 手拼 SQL 带来的注入面与散落难审计。这两条查询都是只读、参数化（drizzle sql
// 模板会自动转参数占位符）、且不接受任何用户输入的统计口径，风险为零；
// 集中放在 lib 层，API 层保持干净，审计时只需要看这一个文件。
import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { browseRecords, chatMessages } from "../db/schema.js";

/** MySQL 服务端版本号；查询失败时返回 null（调用方以此判断数据库联通状态） */
export async function dbServerVersion(): Promise<string | null> {
  try {
    const [rows] = await db.execute(sql`select version() as version`);
    const row = (rows as unknown as { version?: string }[])[0];
    return row?.version ?? null;
  } catch {
    return null;
  }
}

/** 近 N 天活跃用户数：有过提问或浏览行为的去重用户（两张行为表取并集）。
 *  UNION + count(distinct) 的组合 Drizzle 查询构造器表达不了，只能走原生。 */
export async function activeUserCount(since: Date): Promise<number> {
  const [rows] = await db.execute(sql`
    select count(distinct user_id) as value from (
      select user_id from ${chatMessages} where user_id is not null and created_at >= ${since}
      union
      select user_id from ${browseRecords} where created_at >= ${since}
    ) as active_union
  `);
  return Number((rows as unknown as { value?: number | string }[])[0]?.value ?? 0);
}
