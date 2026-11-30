import { Bar,BarChart,CartesianGrid,Legend,Line,LineChart,ResponsiveContainer,Tooltip,XAxis,YAxis } from "recharts";
import { useQuery } from "@tanstack/react-query";
import { AdminChartViewport, AdminResponsiveGrid, ChartPanel } from "@/components/admin/AdminResponsivePanels";
import { api, canUseApi } from "@/lib/api";

// 智能问答运行监控：把每次模型调用的真实台账汇总成运维可读的指标。
// 有了它，回答变慢、失败率上升、知识库没召回这些情况能第一时间看到，不必等师生反馈。
export function AdminLLMOps(){
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ["admin-llm-ops"], queryFn: () => api.analytics.llmOps.query(), enabled: canUseApi(), retry: 1, refetchInterval: 30_000 });
  const overall = data?.overall;
  const successRate = overall && overall.total > 0 ? Math.round((overall.success / overall.total) * 100) : 0;
  const seconds = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} 秒` : `${ms} 毫秒`);
  const money = (micros: number) => (micros / 1_000_000).toFixed(4);
  const costAmounts = (costs: {
    CNY: { estimatedCostMicros: number; callCount: number };
    USD: { estimatedCostMicros: number; callCount: number };
  }) => <>
    {costs.CNY.callCount > 0 ? `¥${money(costs.CNY.estimatedCostMicros)}` : "¥—"}
    {" · "}
    {costs.USD.callCount > 0 ? `$${money(costs.USD.estimatedCostMicros)}` : "$—"}
  </>;
  const researchEvals = data?.researchEvals;
  const researchEvalPanel = researchEvals ? <>
    <section className="admin-panel" aria-labelledby="research-eval-ops-title">
      <h3 id="research-eval-ops-title">科研评测运行账本（近 {researchEvals.windowDays} 天）</h3>
      <p className="admin-data-freshness">{researchEvals.disclaimer}</p>
      {researchEvals.runs.total === 0
        ? <p className="admin-empty">近 {researchEvals.windowDays} 天没有科研评测运行，当前不能据此判断任何模型质量。</p>
        : <div className="ops-cards">
          <article><span>评测运行</span><strong>{researchEvals.runs.total}</strong><small>完成 {researchEvals.runs.completed} · 运行中 {researchEvals.runs.running} · 排队 {researchEvals.runs.queued}</small></article>
          <article><span>运行完成率</span><strong>{researchEvals.runs.completionRate.toFixed(1)}%</strong><small>失败 {researchEvals.runs.failed} · stale {researchEvals.runs.stale} · 取消 {researchEvals.runs.cancelled}</small></article>
          <article><span>逐案通过率</span><strong>{researchEvals.cases.passRate.toFixed(1)}%</strong><small>通过 {researchEvals.cases.passed} / 总计 {researchEvals.cases.total}</small></article>
          <article><span>Trace 覆盖率</span><strong>{researchEvals.cases.traceCoverageRate.toFixed(1)}%</strong><small>完整产品血缘 {researchEvals.traceScopes.productLineage} · Agent 绑定 {researchEvals.traceScopes.agentBinding}</small></article>
          <article><span>逐案 P95</span><strong>{seconds(researchEvals.cases.p95LatencyMs)}</strong><small>P50 {seconds(researchEvals.cases.p50LatencyMs)} · P90 {seconds(researchEvals.cases.p90LatencyMs)} · 样本 {researchEvals.cases.latencySampleSize}</small></article>
          <article><span>评测 Token</span><strong>{(researchEvals.usage.inputTokens + researchEvals.usage.outputTokens).toLocaleString("zh-CN")}</strong><small>输入 {researchEvals.usage.inputTokens.toLocaleString("zh-CN")} · 输出 {researchEvals.usage.outputTokens.toLocaleString("zh-CN")}</small></article>
          <article><span>评测费用</span><strong>¥{(researchEvals.usage.costMicros / 1_000_000).toFixed(4)}</strong><small>候选调用 {researchEvals.usage.candidateCalls} · Judge 调用 {researchEvals.usage.judgeCalls}</small></article>
          <article><span>双顺序 Pair</span><strong>{researchEvals.judgePairs.total}</strong><small>一致 {researchEvals.judgePairs.agreed} · 冲突 {researchEvals.judgePairs.conflict} · 错误 {researchEvals.judgePairs.error} · stale {researchEvals.judgePairs.stale}</small></article>
        </div>}
    </section>

    <section className="admin-panel">
      <h3>评测数据集版本</h3>
      {researchEvals.datasets.length
        ? <section className="admin-table"><table><thead><tr><th>数据集版本</th><th>成熟度</th><th>运行</th><th>完成</th><th>失败 / stale</th></tr></thead><tbody>
          {researchEvals.datasets.map((row) => <tr key={`${row.datasetVersion}:${row.maturity}`}><td>{row.datasetVersion}</td><td>{row.maturity === "gold" ? "专家金标" : row.maturity === "seed" ? "种子" : "金丝雀"}</td><td>{row.total}</td><td>{row.completed}</td><td>{row.failed}</td></tr>)}
        </tbody></table></section>
        : <p className="admin-empty">暂无评测数据集运行记录。</p>}
    </section>

    <section className="admin-panel">
      <h3>服务端指标定义与通过率</h3>
      {researchEvals.metrics.length
        ? <section className="admin-table"><table><thead><tr><th>评测器</th><th>指标</th><th>方向 / 阈值</th><th>平均值</th><th>通过</th><th>通过率</th></tr></thead><tbody>
          {researchEvals.metrics.map((row) => <tr key={`${row.evaluatorType}:${row.metricName}:${row.definitionHash}`}><td>{row.evaluatorType}</td><td>{row.metricName}</td><td>{row.direction} {row.threshold}</td><td>{row.averageValue.toFixed(3)}</td><td>{row.passed} / {row.total}</td><td>{row.passRate.toFixed(1)}%</td></tr>)}
        </tbody></table></section>
        : <p className="admin-empty">暂无服务端评测指标。</p>}
    </section>
  </> : null;

  if (isLoading) return <section><div className="admin-top"><div><span>OPERATIONS</span><h1>问答运行监控</h1></div></div><p className="admin-empty">正在读取运行记录…</p></section>;
  if (isError) return <section>
    <div className="admin-top"><div><span>OPERATIONS</span><h1>问答运行监控</h1><p>近 7 天的智能问答运行情况。</p></div></div>
    <p className="admin-empty" role="alert">运行台账读取失败，不能据此判断为“近期零调用”。<button type="button" className="outline-btn" onClick={() => refetch()}>重新读取</button></p>
  </section>;
  if (!overall || overall.total === 0) return <section>
    <div className="admin-top"><div><span>OPERATIONS</span><h1>问答运行监控</h1><p>近 7 天的智能问答运行情况。</p></div></div>
    <p className="admin-empty">近 7 天还没有师生使用智能问答。有人提问后，这里会显示响应速度、成功率和资料来源分布。</p>
    {researchEvalPanel}
  </section>;

  return <section>
    <div className="admin-top"><div><span>OPERATIONS</span><h1>问答运行监控</h1><p>近 7 天的智能问答运行情况，用于及时发现变慢与失败。</p></div></div>

    {researchEvalPanel}

    <div className="ops-cards">
      <article><span>提问总量</span><strong>{overall.total}</strong><small>近 7 天</small></article>
      <article><span>回答成功率</span><strong>{successRate}%</strong><small>失败 {overall.failed} 次，被限额挡下 {overall.rejected} 次</small></article>
      <article><span>平均等待</span><strong>{seconds(overall.avgLatencyMs)}</strong><small>首字出现约 {seconds(overall.avgFirstTokenMs)}</small></article>
      <article><span>P95 长尾等待</span><strong>{seconds(overall.p95LatencyMs)}</strong><small>P95 首字 {seconds(overall.p95FirstTokenMs)} · 样本 {overall.metricSampleSize}</small></article>
      <article><span>平均回答长度</span><strong>{overall.avgChars} 字</strong><small>越长通常越耗时</small></article>
      <article><span>输入 Token</span><strong>{overall.inputTokens.toLocaleString("zh-CN")}</strong><small>输出 {overall.outputTokens.toLocaleString("zh-CN")} · 推理 {overall.reasoningTokens.toLocaleString("zh-CN")}</small></article>
      <article><span>缓存命中率</span><strong>{overall.cacheHitRate.toFixed(1)}%</strong><small>命中 {overall.cacheReadTokens.toLocaleString("zh-CN")} · 未命中 {overall.cacheMissTokens.toLocaleString("zh-CN")}</small></article>
      <article><span>估算成本</span><strong>{costAmounts(overall.costs)}</strong><small>按调用时单价快照分币种计算{overall.costs.unknown.callCount > 0 ? ` · ${overall.costs.unknown.callCount} 次记录价格或币种未知，无法估算且未并入` : ""}</small></article>
      <article><span>用到校内知识库</span><strong>{overall.withKnowledge} 次</strong><small>占比 {Math.round((overall.withKnowledge / overall.total) * 100)}%</small></article>
      <article><span>用到平台数据</span><strong>{overall.withTools} 次</strong><small>期刊/专家/活动等真实条目</small></article>
      <article><span>用到联网检索</span><strong>{overall.withWeb} 次</strong><small>占比 {Math.round((overall.withWeb / overall.total) * 100)}%</small></article>
    </div>

    <section className="admin-panel">
      <h3>逐模型运行状态</h3>
      {data?.byModel.length
        ? <section className="admin-table"><table><thead><tr><th>模型</th><th>调用</th><th>成功率</th><th>Token（入/出）</th><th>缓存命中</th><th>成本</th><th>平均首字</th><th>平均耗时</th><th>当前熔断</th></tr></thead><tbody>
          {data.byModel.map((row) => {
            const breaker = data.breakers.find((item) => row.model.endsWith(item.model));
            const rate = row.total ? Math.round((row.success / row.total) * 100) : 0;
            return <tr key={row.model}>
              <td>{row.model}</td><td>{row.total}</td><td>{rate}%</td><td>{row.inputTokens.toLocaleString("zh-CN")} / {row.outputTokens.toLocaleString("zh-CN")}</td><td>{row.cacheHitRate.toFixed(1)}%</td><td>{costAmounts(row.costs)}{row.costs.unknown.callCount > 0 ? <small> · 价格或币种未知（{row.costs.unknown.callCount} 次），无法估算</small> : null}</td>
              <td>{seconds(row.avgFirstTokenMs)}</td><td>{seconds(row.avgLatencyMs)}</td>
              <td>{breaker?.open ? `已熔断（连续失败 ${breaker.consecutiveFailures}）` : "正常"}</td>
            </tr>;
          })}
        </tbody></table></section>
        : <p className="admin-empty">暂无逐模型调用记录。</p>}
    </section>

    <AdminResponsiveGrid variant="charts" aria-label="智能问答运行趋势图表">
      <ChartPanel title="每日提问量与失败次数"><AdminChartViewport aria-label="每日提问量与失败次数">
        <ResponsiveContainer width="100%" height="100%"><LineChart data={data?.byDay ?? []}>
          <CartesianGrid strokeDasharray="3 3"/><XAxis dataKey="day" minTickGap={20} tickMargin={8}/><YAxis allowDecimals={false} width={34}/><Tooltip/><Legend/>
          <Line type="monotone" dataKey="total" name="提问量" stroke="#1689f5" strokeWidth={3} dot={false}/>
          <Line type="monotone" dataKey="failed" name="失败次数" stroke="#e2574c" strokeWidth={3} dot={false}/>
        </LineChart></ResponsiveContainer>
      </AdminChartViewport></ChartPanel>
      <ChartPanel title="各功能平均等待时长"><AdminChartViewport aria-label="各功能平均等待时长">
        <ResponsiveContainer width="100%" height="100%"><BarChart data={data?.byFeature ?? []} layout="vertical" margin={{ left: 4, right: 12 }}>
          <CartesianGrid strokeDasharray="3 3"/><XAxis type="number"/><YAxis type="category" dataKey="feature" width={82}/><Tooltip formatter={(value: number) => `${value} 毫秒`}/>
          <Bar dataKey="avgLatencyMs" name="平均等待" fill="#8b5cf6" radius={[0,8,8,0]}/>
        </BarChart></ResponsiveContainer>
      </AdminChartViewport></ChartPanel>
    </AdminResponsiveGrid>

    <AdminResponsiveGrid variant="information" aria-label="运行状态明细">
    <section className="admin-panel admin-responsive-info-panel--wide">
      {/* 列表只截取 10 条，标题必须点明总量，否则管理员会误以为失败只有这几次 */}
      <h3>最近未能正常回答的调用（共 {overall.failed + overall.rejected} 次，显示最近 10 条）</h3>
      {data?.recentFailures.length
        ? <section className="admin-table"><table><thead><tr><th>时间</th><th>功能</th><th>模型</th><th>结果</th><th>原因分类</th></tr></thead><tbody>
          {data.recentFailures.map((row) => <tr key={row.id}>
            <td>{new Date(row.createdAt).toLocaleString("zh-CN")}</td>
            <td>{row.feature}</td><td>{row.model ?? "未记录"}</td>
            <td>{row.status === "rejected" ? "被限额挡下" : "生成失败"}</td>
            <td>{row.errorCategory ?? row.failReason ?? "—"}</td>
          </tr>)}
        </tbody></table></section>
        : <p className="admin-empty">近 7 天没有失败记录。</p>}
    </section>

    <section className="admin-panel">
      <h3>等待时间最长的提问</h3>
      {data?.slowest.length
        ? <section className="admin-table"><table><thead><tr><th>时间</th><th>功能</th><th>模型</th><th>等待</th><th>回答长度</th></tr></thead><tbody>
          {data.slowest.map((row) => <tr key={row.id}>
            <td>{new Date(row.createdAt).toLocaleString("zh-CN")}</td>
            <td>{row.feature}</td><td>{row.model ?? "未记录"}</td>
            <td>{seconds(row.latencyMs)}</td>
            <td>{row.answerChars} 字</td>
          </tr>)}
        </tbody></table></section>
        : <p className="admin-empty">暂无记录。</p>}
    </section>

    <section className="admin-panel">
      <h3>熔断历史（近 7 天，最近 50 条）</h3>
      {data?.circuitHistory.length
        ? <section className="admin-table"><table><thead><tr><th>时间</th><th>模型</th><th>事件</th><th>连续失败</th><th>原因分类</th></tr></thead><tbody>
          {data.circuitHistory.map((row) => <tr key={row.id}><td>{new Date(row.createdAt).toLocaleString("zh-CN")}</td><td>{row.model}</td><td>{row.eventType}</td><td>{row.consecutiveFailures}</td><td>{row.reasonCategory ?? "—"}</td></tr>)}
        </tbody></table></section>
        : <p className="admin-empty">近 7 天没有熔断状态变化。</p>}
    </section>
    </AdminResponsiveGrid>
  </section>;
}
