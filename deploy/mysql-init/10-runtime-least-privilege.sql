-- MySQL 官方镜像会先给 MYSQL_USER 整库 ALL；本初始化脚本在新卷首次启动时
-- 立即收敛为业务运行所需的最小 DML 权限。既有卷由一键部署脚本重复执行同一合同。
REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'subject_agent'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON `subject_agent`.* TO 'subject_agent'@'%';
FLUSH PRIVILEGES;
