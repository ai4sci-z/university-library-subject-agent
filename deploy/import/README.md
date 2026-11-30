# 目标环境数据交换目录

这里是部署时挂载给迁移工具的只读交换目录。真实甲方数据可能含授权或个人信息，默认全部被
`.gitignore` 排除，不得提交到仓库。

甲方期刊清单接入方式：

1. 将 CSV 放到本目录，例如 `journals.csv`；
2. 在该目标服务器自己的 `deploy/.env.production` 中设置：

   ```dotenv
   DEPLOY_DATA_PROFILE=customer
   DEPLOY_JOURNAL_IMPORT_FILE=/data/import/journals.csv
   ```

3. 执行 `bash deploy/一键部署.sh`。脚本会验证文件可读并幂等导入；文件缺失或导入失败会停止发布。

`customer` 档位不会自动删除数据库中已有记录。若需要从当前演示数据切换为甲方全量数据，必须先备份，
再按双方确认的数据迁移方案清理或映射，禁止一键部署脚本静默删除业务数据。
