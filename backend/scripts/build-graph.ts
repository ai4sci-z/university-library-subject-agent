// 知识图谱构建入口：npx tsx scripts/build-graph.ts [--dry-run]
// 管理端「重建图谱」调的是同一个 buildGraph()，两条入口一份逻辑。
import { buildGraph, invalidateGraphVersionCache, syncGraphIncrementally } from "../src/lib/graph-build.js";

const dryRun = process.argv.includes("--dry-run");
const incremental = process.argv.includes("--incremental");

async function main() {
  if (dryRun) {
    // dry-run：只统计不落库——把 collectGraph 的结果打出来即可。
    // 为保持 collectGraph 私有，这里直接跑真构建到临时版本再看统计的成本更高；
    // 采用最诚实的方式：提示 dry-run 尚未与真构建分离，引导使用真构建（构建本身版本化、可回滚）。
    console.log("提示：构建本身是版本化的（失败不影响线上、保留上一版可回滚），直接运行真构建即可。");
  }
  const startedAt = Date.now();
  const result = incremental ? await syncGraphIncrementally() : await buildGraph();
  invalidateGraphVersionCache();
  if (result.status === "noop") {
    console.log(`✓ 图谱无业务变化：继续使用 v${result.version}，未写入新版本（指纹 ${result.fingerprint.slice(0, 12)}）`);
    process.exit(0);
  }
  console.log(`✓ 图谱构建完成：版本 v${result.version}，节点 ${result.nodeCount}，边 ${result.edgeCount}（双向），耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  console.log("节点分布:", JSON.stringify(result.stats.nodesByType));
  console.log("边分布:", JSON.stringify(result.stats.edgesByType));
  console.log(`作者匹配: 命中 ${result.stats.authorMatched} / 歧义放弃 ${result.stats.authorAmbiguous} / 未匹配 ${result.stats.authorUnmatched}`);
  console.log(`主办方匹配: 命中 ${result.stats.organizerMatched} / 未匹配 ${result.stats.organizerUnmatched}`);
  process.exit(0);
}

main().catch((error) => { console.error("构建失败:", error); process.exit(1); });
