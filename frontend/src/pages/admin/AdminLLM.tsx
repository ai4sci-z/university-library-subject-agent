import { FormEvent, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { AdminActionArea, AdminInfoGrid } from "@/components/admin/AdminResponsivePanels";
import { useToast } from "@/components/common/Toast";

export function AdminLLM() {
  const { toast, toastNode } = useToast();
  const queryClient = useQueryClient();
  const [provider, setProvider] = useState("OpenAI 兼容接口");
  const [modelName, setModelName] = useState("academic-assistant");
  const [endpoint, setEndpoint] = useState("");
  const [recallLimit, setRecallLimit] = useState(8);
  const [citationStrategy, setCitationStrategy] = useState<"required" | "on-demand">("required");
  const [safetyEnabled, setSafetyEnabled] = useState(true);
  const [temperature, setTemperature] = useState(0.3);
  // 初始值与后端 defaultLLMConfig 保持一致（4096），避免页面还没加载完就展示一个与实际不符的数
  const [maxTokens, setMaxTokens] = useState(4096);
  const [dirty, setDirty] = useState(false);
  const query = useQuery({
    queryKey: ["admin-llm-settings"],
    queryFn: () => api.settings.getLLM.query(),
    enabled: canUseApi(),
    retry: 1
  });

  useEffect(() => {
    const config = query.data?.config;
    if (!config || dirty) return;
    setProvider(config.provider);
    setModelName(config.modelName);
    setEndpoint(config.endpoint ?? "");
    setRecallLimit(config.recallLimit);
    setCitationStrategy(config.citationStrategy);
    setSafetyEnabled(config.safetyEnabled);
    setTemperature(config.temperature);
    setMaxTokens(config.maxTokens);
  }, [dirty, query.data]);

  // 表单当前值打包：保存与测试共用，保证「测试连接」测的就是眼前填的这份
  const formValues = {
    provider,
    modelName,
    endpoint,
    recallLimit,
    citationStrategy,
    safetyEnabled,
    temperature,
    maxTokens
  };

  const testConnection = useMutation({
    // 把表单当前值传给后端做测试：管理员改完还没保存也能先验证，不必先落库
    mutationFn: () => api.settings.testLLM.mutate(formValues),
    onSuccess: (result) => toast(result.ok
      ? `连接正常：模型 ${result.model}，耗时 ${result.latencyMs}ms，样例回复「${result.sample}」`
      : `连接失败：${result.message}`),
    onError: () => toast("测试请求失败，请确认后端正在运行。")
  });
  const save = useMutation({
    mutationFn: () => api.settings.updateLLM.mutate(formValues),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin-llm-settings"] });
      await queryClient.invalidateQueries({ queryKey: ["admin-overview"] });
      setDirty(false);
      toast("配置已保存；密钥由服务器统一管理，不会出现在网页中。");
    },
    onError: () => toast("配置保存失败，请确认完整开发环境正在运行。")
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  // 运行时封顶值：后端调用模型前会把 maxTokens 压到这个数（见 backend lib/llm.ts），
  // 表单允许存更大的值，但要让管理员知道存了也不会生效
  const ceiling = query.data?.maxTokensCeiling;
  const updatedAt = query.data?.updatedAt;

  return <section>
    <div className="admin-top"><div><span>AI CONFIGURATION</span><h1>LLM 配置</h1><p>配置模型服务、知识库检索、引用策略和安全参数。</p></div></div>
    {toastNode}
    {query.isError ? <div className="detail-section"><p>加载失败，请重试</p><button type="button" className="outline-btn" onClick={() => query.refetch()}>重试</button></div> : null}
    <form className="admin-form-preview admin-llm-form" onSubmit={submit}>
      <h3>模型服务与回答策略</h3>
      <div className="form-grid">
        <label><span className="form-field-label">服务商</span><select value={provider} onChange={(event) => { setProvider(event.target.value); setDirty(true); }}><option>OpenAI 兼容接口</option><option>校内私有化模型</option></select></label>
        <label><span className="form-field-label">模型名称</span><input value={modelName} onChange={(event) => { setModelName(event.target.value); setDirty(true); }} /></label>
        <label><span className="form-field-label">接口地址</span><input value={endpoint} onChange={(event) => { setEndpoint(event.target.value); setDirty(true); }} placeholder="由部署环境提供" /></label>
        <label><span className="form-field-label">知识库召回数量</span><input type="number" min="1" max="50" value={recallLimit} onChange={(event) => { setRecallLimit(Number(event.target.value)); setDirty(true); }} /></label>
        <label><span className="form-field-label">引用策略</span><select value={citationStrategy} onChange={(event) => { setCitationStrategy(event.target.value as "required" | "on-demand"); setDirty(true); }}><option value="required">强制展示参考来源</option><option value="on-demand">按需展示来源</option></select></label>
        <label><span className="form-field-label">内容安全检查</span><select value={safetyEnabled ? "enabled" : "disabled"} onChange={(event) => { setSafetyEnabled(event.target.value === "enabled"); setDirty(true); }}><option value="enabled">启用</option><option value="disabled">关闭</option></select></label>
        <label><span className="form-field-label">回答温度</span><input type="number" min="0" max="2" step="0.1" value={temperature} onChange={(event) => { setTemperature(Number(event.target.value)); setDirty(true); }} /></label>
        <label><span className="form-field-label">最大输出长度</span>
          <input type="number" min="128" max="32768" value={maxTokens} onChange={(event) => { setMaxTokens(Number(event.target.value)); setDirty(true); }} />
          {typeof ceiling === "number" ? <small style={{ display: "block", color: maxTokens > ceiling ? "#c0392b" : undefined }}>
            当前输出上限：{ceiling} tokens{maxTokens > ceiling ? `。当前填写值超过平台上限，保存后将按 ${ceiling} tokens 执行。` : ""}
          </small> : null}
        </label>
      </div>
      <AdminActionArea className="admin-llm-action-area" data-admin-llm-actions>
        <div className="admin-llm-action-buttons">
          <button className="btn primary" disabled={save.isPending || !dirty}>保存配置</button>
          <button type="button" className="outline-btn" disabled={testConnection.isPending} onClick={() => testConnection.mutate()}>{testConnection.isPending ? "正在测试…" : "测试连接"}</button>
        </div>
        <AdminInfoGrid className="admin-llm-status-grid">
          <span className="admin-llm-status-item">测试使用当前表单值（无需先保存）</span>
          {/* 状态判别依据 updatedAt：接口返回 config 不代表用过保存（无记录时返回的是默认值） */}
          <span className="admin-llm-status-item"><span className="chip blue">
            {query.isPending ? "读取中…" : updatedAt ? "已加载线上配置" : "使用默认配置"}
          </span></span>
          {updatedAt ? <span className="admin-llm-status-item">最后保存于 {new Date(updatedAt).toLocaleString("zh-CN")}</span> : null}
        </AdminInfoGrid>
      </AdminActionArea>
    </form>
  </section>;
}
