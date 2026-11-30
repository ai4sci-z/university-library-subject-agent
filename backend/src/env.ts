import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 在解析配置前先加载 backend/.env（无论以哪种方式启动进程都生效）。
// 只填补缺失项，不覆盖已显式设置的环境变量；生产环境由部署编排注入，不依赖本文件。
const backendRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const localEnvPath = join(backendRoot, ".env");
if (existsSync(localEnvPath)) {
  for (const line of readFileSync(localEnvPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

import { z } from "zod";

const optionalUrl = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().url().optional()
);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8787),
  DATABASE_URL: z.string().url().default("mysql://subject_agent:subject_agent_password@127.0.0.1:3306/subject_agent"),
  JWT_SECRET: z.string().min(16).default("local-development-secret-change-before-production"),
  CORS_ORIGIN: z.string().default("http://127.0.0.1:5173"),
  FRONTEND_URL: z.string().url().default("http://127.0.0.1:5173"),
  OAUTH_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  OAUTH_PROVIDER_NAME: z.string().min(1).default("Kimi"),
  OAUTH_AUTHORIZE_URL: optionalUrl,
  OAUTH_TOKEN_URL: optionalUrl,
  OAUTH_USERINFO_URL: optionalUrl,
  OAUTH_CLIENT_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  OAUTH_CLIENT_SECRET: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  OAUTH_REDIRECT_URI: optionalUrl,
  OAUTH_SCOPES: z.string().min(1).default("openid profile email")
});

export const env = envSchema.parse(process.env);
