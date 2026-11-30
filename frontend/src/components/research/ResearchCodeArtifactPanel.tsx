import { FormEvent, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

type CodeArtifact = Awaited<ReturnType<typeof api.researchCodeArtifacts.list.query>>["items"][number];
type CodeManifest = Parameters<typeof api.researchCodeArtifacts.create.mutate>[0]["artifact"];

const DEFAULT_CODE = "def summarize():\n    return {\"status\": \"ready\"}\n";
const DEFAULT_ASSUMPTION = "当前函数不读取外部数据；后续数据输入必须在新修订中显式声明";
const NEW_ARTIFACT = "__new__";

function requestKey() {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `code-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function riskClass(risk: string) {
  if (risk === "low") return "bg-emerald-50 text-emerald-700";
  if (risk === "moderate") return "bg-amber-50 text-amber-800";
  return "bg-red-50 text-red-700";
}

function riskLabel(risk: string) {
  return risk === "low" ? "低风险" : risk === "moderate" ? "需人工复核" : risk === "high" ? "高风险" : "严重风险";
}

function validationLabel(status: string) {
  return status === "passed" ? "静态验证通过" : status === "passed_with_warnings" ? "静态验证通过但有警告" : "静态验证失败";
}

export function ResearchCodeArtifactPanel(props: {
  projectId: number;
  canWrite: boolean;
}) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState("");
  const [title, setTitle] = useState("研究分析脚本");
  const [code, setCode] = useState(DEFAULT_CODE);
  const [usesStdin, setUsesStdin] = useState(false);
  const [dependenciesJson, setDependenciesJson] = useState("[]");
  const [assumptions, setAssumptions] = useState(DEFAULT_ASSUMPTION);
  const [changeSummary, setChangeSummary] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");

  const artifacts = useQuery({
    queryKey: ["research-code-artifacts", props.projectId],
    queryFn: () => api.researchCodeArtifacts.list.query({ projectId: props.projectId, limit: 100 })
  });
  const selected = useMemo(() => artifacts.data?.items.find((item) => item.publicId === selectedId) ?? null,
    [artifacts.data?.items, selectedId]);

  useEffect(() => {
    const items = artifacts.data?.items ?? [];
    if (items.length && selectedId !== NEW_ARTIFACT && !items.some((item) => item.publicId === selectedId)) setSelectedId(items[0]!.publicId);
    if (!items.length && selectedId && selectedId !== NEW_ARTIFACT) setSelectedId("");
  }, [artifacts.data?.items, selectedId]);

  useEffect(() => {
    if (!selected) return;
    const manifest = selected.currentRevision.artifact;
    setTitle(selected.title);
    setCode(manifest.code);
    setUsesStdin(manifest.inputs.some((item) => item.kind === "stdin"));
    setDependenciesJson(JSON.stringify(manifest.dependencies, null, 2));
    setAssumptions(manifest.assumptions.join("\n"));
    setChangeSummary("");
    setFormError("");
  }, [selected?.currentRevision.publicId]);

  function manifest(): CodeManifest {
    let dependencies: CodeManifest["dependencies"];
    try {
      const parsed = JSON.parse(dependenciesJson) as unknown;
      if (!Array.isArray(parsed)) throw new Error();
      dependencies = parsed as CodeManifest["dependencies"];
    } catch {
      throw new Error("依赖声明必须是 JSON 数组，并使用精确的 ==版本约束");
    }
    const assumptionRows = assumptions.split("\n").map((item) => item.trim()).filter(Boolean);
    if (!assumptionRows.length) throw new Error("至少填写一条复现假设");
    return {
      schemaVersion: "research-python-code-artifact.v1",
      language: "python",
      code,
      entrypoint: { kind: "function", file: "main.py", callable: "summarize" },
      runtime: { implementation: "cpython", pythonVersion: "3.8", runCommand: ["python3", "main.py"] },
      dependencies,
      inputs: usesStdin ? [{ name: "payload", kind: "stdin", dataType: "UTF-8 text", required: true, description: "标准输入中的研究数据" }] : [],
      outputs: [{ name: "result", kind: "return", dataType: "JSON-compatible value", description: "summarize 函数返回的研究结果" }],
      seed: { mode: "not_applicable", rationale: "当前代码未声明随机过程；如引入随机性必须建立新的代码修订并固定种子" },
      assumptions: assumptionRows
    };
  }

  const save = useMutation({
    mutationFn: async () => {
      const artifact = manifest();
      if (selected) return api.researchCodeArtifacts.createRevision.mutate({
        projectId: props.projectId,
        artifactPublicId: selected.publicId,
        expectedCurrentRevisionPublicId: selected.currentRevision.publicId,
        requestKey: requestKey(),
        artifact,
        changeSummary: changeSummary.trim() || "人工编辑代码与复现契约"
      });
      return api.researchCodeArtifacts.create.mutate({
        projectId: props.projectId, title: title.trim(), requestKey: requestKey(), artifact
      });
    },
    onSuccess: async (result) => {
      setSelectedId(result.item.publicId);
      setNotice(selected
        ? `已基于精确 revision ${selected.currentRevision.publicId.slice(0, 8)}… 保存不可变修订 v${result.item.currentRevision.revisionNo}。`
        : "已保存新的 Python 代码文本产物及首个不可变修订。");
      setFormError("");
      await queryClient.invalidateQueries({ queryKey: ["research-code-artifacts", props.projectId] });
    },
    onError: (error) => {
      const stale = /变化|CONFLICT|conflict/i.test(error.message);
      setFormError(stale
        ? "当前代码修订已被其他会话更新。请刷新到最新 revision，核对差异后再保存。"
        : `${error.message}。静态验证未通过，高风险或失败代码不会建立修订。`);
    }
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    setFormError("");
    if (!props.canWrite) return;
    if (!title.trim() || !code.trim()) {
      setFormError("标题和 Python 代码不能为空");
      return;
    }
    save.mutate();
  }

  function startNew() {
    setSelectedId(NEW_ARTIFACT);
    setTitle("研究分析脚本");
    setCode(DEFAULT_CODE);
    setUsesStdin(false);
    setDependenciesJson("[]");
    setAssumptions(DEFAULT_ASSUMPTION);
    setChangeSummary("");
    setFormError("");
    setNotice("");
  }

  return <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="research-code-artifact-title">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="research-code-artifact-title" className="text-xl font-semibold text-slate-900">Python 代码文本产物</h2>
        <p className="mt-1 max-w-3xl text-sm leading-6 text-slate-500">保存可复核的代码、依赖、I/O 与来源说明。系统只做 AST/编译等价静态验证，不安装依赖，也不执行用户代码。</p>
      </div>
      <button className="outline-btn" type="button" disabled={!props.canWrite} onClick={startNew}>新建代码产物</button>
    </div>
    <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-semibold text-amber-900" role="note">未执行 · 不可声称可运行或可执行。高风险或静态验证失败的代码不会保存为 Artifact revision。</p>

    <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(240px,0.75fr)_minmax(0,1.6fr)]">
      <aside aria-label="代码产物列表">
        <div className="flex items-baseline justify-between"><h3 className="font-semibold text-slate-900">不可变产物</h3><span className="text-xs text-slate-500">{artifacts.data?.items.length ?? 0} 个</span></div>
        {artifacts.isLoading ? <div className="empty-state">正在读取代码产物…</div> : null}
        {artifacts.error ? <p className="mt-3 text-sm text-red-600" role="alert">{artifacts.error.message}</p> : null}
        <div className="mt-3 grid gap-2">{artifacts.data?.items.map((item) => <button
          key={item.publicId} type="button" onClick={() => setSelectedId(item.publicId)}
          className={`rounded-xl border p-3 text-left ${selectedId === item.publicId ? "border-sky-400 bg-sky-50" : "border-slate-200 bg-white hover:border-slate-300"}`}
        >
          <span className="block font-medium text-slate-900">{item.title}</span>
          <span className="mt-1 block text-xs text-slate-500">v{item.currentRevision.revisionNo} · artifact v{item.version}</span>
          <code className="mt-1 block overflow-hidden text-ellipsis text-[10px] text-slate-400">{item.currentRevision.artifactHash}</code>
        </button>)}</div>
        {!artifacts.isLoading && !artifacts.error && !artifacts.data?.items.length ? <div className="empty-state">尚无代码产物。</div> : null}
      </aside>

      <form onSubmit={submit} className="min-w-0 rounded-xl border border-slate-200 p-4" aria-label={selected ? "编辑代码修订" : "创建代码产物"}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div><h3 className="font-semibold text-slate-900">{selected ? `建立 ${selected.title} 的新修订` : "建立首个不可变修订"}</h3>
            {selected ? <p className="mt-1 break-all font-mono text-[11px] text-slate-500">CAS 基线：artifact v{selected.version} · revision {selected.currentRevision.publicId}</p> : null}</div>
          {!props.canWrite ? <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">只读角色</span> : null}
        </div>
        <label className="mt-4 grid gap-1 text-sm font-medium text-slate-700">产物标题
          <input className="rounded-lg border border-slate-300 px-3 py-2" value={title} disabled={!props.canWrite || Boolean(selected)} maxLength={255} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="mt-3 grid gap-1 text-sm font-medium text-slate-700">Python 代码
          <textarea className="min-h-64 rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm leading-6" value={code} disabled={!props.canWrite} spellCheck={false} onChange={(event) => setCode(event.target.value)} />
        </label>
        <label className="mt-3 flex items-start gap-2 text-sm text-slate-700"><input className="mt-1 h-4 w-4" type="checkbox" checked={usesStdin} disabled={!props.canWrite} onChange={(event) => setUsesStdin(event.target.checked)} /><span>代码读取标准输入；将其纳入明确 I/O 契约。</span></label>
        <label className="mt-3 grid gap-1 text-sm font-medium text-slate-700">依赖 JSON
          <textarea className="min-h-24 rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs" value={dependenciesJson} disabled={!props.canWrite} onChange={(event) => setDependenciesJson(event.target.value)} />
          <span className="text-xs font-normal text-slate-500">第三方依赖必须声明 importNames，并使用精确版本，例如 ==2.3.1；首片不会安装依赖。</span>
        </label>
        <label className="mt-3 grid gap-1 text-sm font-medium text-slate-700">复现假设（每行一条）
          <textarea className="min-h-20 rounded-lg border border-slate-300 px-3 py-2 text-sm" value={assumptions} disabled={!props.canWrite} onChange={(event) => setAssumptions(event.target.value)} />
        </label>
        {selected ? <label className="mt-3 grid gap-1 text-sm font-medium text-slate-700">修订说明
          <input className="rounded-lg border border-slate-300 px-3 py-2" value={changeSummary} disabled={!props.canWrite} maxLength={1000} onChange={(event) => setChangeSummary(event.target.value)} placeholder="说明本次修改及复现影响" />
        </label> : null}
        <button className="btn primary mt-4" type="submit" disabled={!props.canWrite || save.isPending || !title.trim() || !code.trim()}>{save.isPending ? "正在静态验证…" : selected ? "静态验证并保存新修订" : "静态验证并创建产物"}</button>
        {notice ? <p className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{notice}</p> : null}
        {formError ? <div className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert"><p>{formError}</p>{/变化|更新/.test(formError) ? <button className="mt-2 underline" type="button" onClick={() => artifacts.refetch()}>刷新最新 revision</button> : null}</div> : null}
      </form>
    </div>

    {selected ? <section className="mt-5 rounded-xl border border-slate-200 p-4" aria-label="当前静态验证报告">
      <div className="flex flex-wrap items-center justify-between gap-2"><div><h3 className="font-semibold text-slate-900">当前 revision v{selected.currentRevision.revisionNo}</h3><code className="text-[11px] text-slate-500">sha256:{selected.currentRevision.validationHash}</code></div><div className="flex gap-2"><span className={`rounded-full px-3 py-1 text-xs ${riskClass(selected.currentRevision.riskLevel)}`}>{riskLabel(selected.currentRevision.riskLevel)}</span><span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700">{validationLabel(selected.currentRevision.validationStatus)}</span></div></div>
      <div className="mt-4 grid gap-3 md:grid-cols-3 text-sm"><div className="rounded-lg bg-slate-50 p-3"><b>依赖</b><p className="mt-1 break-words text-slate-600">{selected.currentRevision.artifact.dependencies.map((item) => `${item.name}${item.versionConstraint}`).join("、") || "仅标准库"}</p></div><div className="rounded-lg bg-slate-50 p-3"><b>观察到的输入</b><p className="mt-1 text-slate-600">{selected.currentRevision.validation.io.observedInputs.join("、") || "无"}</p></div><div className="rounded-lg bg-slate-50 p-3"><b>观察到的输出</b><p className="mt-1 text-slate-600">{selected.currentRevision.validation.io.observedOutputs.join("、") || "无"}</p></div></div>
      <div className="mt-4"><h4 className="text-sm font-semibold text-slate-900">静态发现（{selected.currentRevision.validation.findings.length}）</h4>{selected.currentRevision.validation.findings.length ? <ul className="mt-2 grid gap-2">{selected.currentRevision.validation.findings.map((finding, index) => <li key={`${finding.code}-${finding.line ?? "x"}-${index}`} className="rounded-lg border border-slate-200 p-3 text-sm"><div className="flex flex-wrap justify-between gap-2"><b>{finding.code}</b><span className={`rounded px-2 py-0.5 text-xs ${riskClass(finding.severity)}`}>{riskLabel(finding.severity)}</span></div><p className="mt-1 text-slate-600">{finding.message}</p><code className="mt-1 block text-[11px] text-slate-400">{finding.symbol}{finding.line ? ` · line ${finding.line}` : ""}</code></li>)}</ul> : <p className="mt-2 text-sm text-emerald-700">未发现需要提示的静态风险。</p>}</div>
      <dl className="mt-4 grid gap-2 border-t border-slate-200 pt-4 text-xs text-slate-500 sm:grid-cols-2"><div><dt>模型/作者通道</dt><dd className="break-all font-mono">{selected.currentRevision.provenance.modelAlias}</dd></div><div><dt>Prompt / 工具</dt><dd className="break-all font-mono">{selected.currentRevision.provenance.promptVersion} · {selected.currentRevision.provenance.toolVersion}</dd></div><div><dt>验证器</dt><dd className="break-all font-mono">{selected.currentRevision.provenance.validatorVersion}</dd></div><div><dt>执行声明</dt><dd className="font-semibold text-amber-800">executionPerformed=false · executableClaimAllowed=false</dd></div></dl>
    </section> : null}
  </section>;
}
