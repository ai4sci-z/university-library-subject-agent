import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { AppRouter } from "../src/api/root.js";

const endpoint = process.env.API_URL ?? "http://127.0.0.1:8787/trpc";

function createClient(token?: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: endpoint,
        headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : undefined
      })
    ]
  });
}

async function main() {
  const publicClient = createClient();
  const publicResources = await publicClient.resources.list.query({ page: 1, pageSize: 5 });
  if (!publicResources.items.length) throw new Error("公开资源查询没有返回初始化数据");

  const login = await publicClient.localAuth.login.mutate({ username: "admin", password: "Admin123!", expectedRole: "admin" });
  const adminClient = createClient(login.token);
  const summary = await adminClient.analytics.summary.query();
  const userCenter = await adminClient.analytics.userCenter.query();
  if (!summary.users || !summary.resources) throw new Error("管理端统计没有读取到数据库数据");
  if (!userCenter.totalUsers) throw new Error("用户个人中心管理没有读取到数据库统计");
  const [publications, journalReviews, consultations] = await Promise.all([
    adminClient.publications.list.query({ page: 1, pageSize: 30 }),
    adminClient.journalReviews.list.query(),
    adminClient.consultations.list.query()
  ]);
  if (!publications.items.length) throw new Error("学术成果审核队列没有初始化数据");
  if (!journalReviews.items.length) throw new Error("期刊评价审核队列没有初始化数据");
  if (!consultations.items.length) throw new Error("专家咨询队列没有初始化数据");

  const marker = `smoke-${Date.now()}`;
  const created = await adminClient.resources.create.mutate({
    title: `自动联调测试资源 ${marker}`,
    subject: "交叉学科",
    resourceType: "paper",
    author: "自动化测试",
    description: "用于验证管理员新增和删除数据库闭环。"
  });
  const detail = await publicClient.resources.byId.query({ id: created.id });
  if (!detail.title.includes(marker)) throw new Error("新增资源无法通过公开详情接口读取");
  await adminClient.favorites.add.mutate({ id: created.id });
  const favorites = await adminClient.favorites.listMine.query();
  if (!favorites.items.some((item) => item.resourceId === created.id)) throw new Error("资源收藏没有写入数据库");
  await adminClient.favorites.remove.mutate({ id: created.id });
  const llmSettings = await adminClient.settings.getLLM.query();
  if (!llmSettings.config.modelName) throw new Error("LLM 配置没有从数据库配置层返回");
  await adminClient.resources.remove.mutate({ id: created.id });

  console.log(JSON.stringify({
    ok: true,
    checks: ["public-query", "jwt-admin", "database-summary", "user-center-summary", "publication-review", "journal-review", "expert-consultation", "create", "read", "favorite", "llm-settings", "delete"],
    counts: summary
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
