import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { env } from "../env.js";
import * as schema from "./schema.js";

export const pool = mysql.createPool({
  uri: env.DATABASE_URL,
  // TIMESTAMP 统一按 UTC 与 MySQL 交换；展示/自然日聚合再显式转换为 Asia/Shanghai。
  // 不固定时区时，本机（CST）与生产容器（UTC）会把同一个 Date 写成不同的墙上时间。
  timezone: "Z",
  // 并发连接数：几百人同时在线用默认值即可；上千并发时调高 DB_POOL_SIZE（需同步评估 MySQL max_connections）
  connectionLimit: Number(process.env.DB_POOL_SIZE) || 20,
  waitForConnections: true,
  // 有限队列：数据库变慢时无限排队会把 Node 内存和反代连接一起拖垮，
  // 排到上限直接快速失败，让上层返回「稍后再试」而不是整站雪崩
  queueLimit: Number(process.env.DB_QUEUE_LIMIT) || 100,
  connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT_MS) || 10_000,
  enableKeepAlive: true
});

export const db = drizzle(pool, { schema, mode: "default" });
