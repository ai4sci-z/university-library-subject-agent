-- 单设备登录：会话版本号。登录时 +1 并写入 JWT，鉴权时比对，
-- 旧设备的 JWT 版本落后即视为已被踢下线。
ALTER TABLE `local_users` ADD COLUMN `session_version` int NOT NULL DEFAULT 1;
