import { useEffect, useRef, useState } from "react";
import { Save, Undo2 } from "lucide-react";
import { api } from "@/lib/api";
import { isResearchPlanContentUnavailable } from "@/lib/research-plan-errors";
import "./research-plan-approval-policy.css";

export type ApprovalPolicyNode = {
  key: string; title: string; kind: string; dependsOn: string[]; requiresUserApproval?: boolean;
};
export type ApprovalPolicyState = { identity: string; dirty: boolean; saving: boolean };
type PolicyPlan = {
  id: string; projectId: number; version: number; status: string;
  currentVersion: { id: string; contentHash: string; status: string;
    topologicalOrder: string[]; plan: { nodes: ApprovalPolicyNode[] } };
};
type SavedPlan = Awaited<ReturnType<typeof api.researchPlans.setApprovalPolicy.mutate>>["plan"];

export function ResearchPlanApprovalPolicy({ plan, identity, canWrite, disabled, onStateChange, onSaved, onContentUnavailable }: {
  plan: PolicyPlan;
  identity: string;
  canWrite: boolean;
  disabled: boolean;
  onStateChange: (state: ApprovalPolicyState) => void;
  onSaved: (plan: SavedPlan) => void;
  onContentUnavailable: (cause: unknown) => void;
}) {
  const nodes = plan.currentVersion.plan.nodes;
  const mandatory = nodes.filter((node) => node.kind === "review" && !nodes.some((other) => other.dependsOn.includes(node.key))).map((node) => node.key);
  const baseline = nodes.filter((node) => node.requiresUserApproval || mandatory.includes(node.key)).map((node) => node.key).sort();
  const [selected, setSelected] = useState<string[]>(baseline);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const busy = useRef(false);
  const attempt = useRef<{ payload: string; key: string } | null>(null);
  const editable = canWrite && plan.status === "active" && plan.currentVersion.status === "draft";
  const dirty = JSON.stringify(selected) !== JSON.stringify(baseline);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  function change(next: string[]) {
    if (busy.current) return;
    const keys = [...new Set([...next, ...mandatory])].sort();
    setSelected(keys);
    setError("");
    onStateChange({ identity, dirty: JSON.stringify(keys) !== JSON.stringify(baseline), saving: false });
  }

  async function save() {
    if (!editable || disabled || !dirty || busy.current) return;
    const payload = {
      projectId: plan.projectId, planId: plan.id, expectedPlanVersion: plan.version,
      parentVersionId: plan.currentVersion.id, parentContentHash: plan.currentVersion.contentHash,
      requiredNodeKeys: selected
    };
    const fingerprint = JSON.stringify(payload);
    if (attempt.current?.payload !== fingerprint) attempt.current = { payload: fingerprint, key: crypto.randomUUID() };
    busy.current = true;
    setSaving(true);
    setError("");
    onStateChange({ identity, dirty, saving: true });
    try {
      const result = await api.researchPlans.setApprovalPolicy.mutate({ ...payload, requestKey: attempt.current.key });
      if (!alive.current) return;
      onStateChange({ identity, dirty: false, saving: false });
      onSaved(result.plan);
    } catch (cause) {
      if (alive.current) {
        if (isResearchPlanContentUnavailable(cause)) {
          onContentUnavailable(cause);
          return;
        }
        setError(cause instanceof Error ? cause.message : "确认设置未能保存，请保留选择后重试。");
        onStateChange({ identity, dirty, saving: false });
      }
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  }

  return <fieldset className="research-plan-approval-policy" aria-label="计划执行前确认设置">
    <legend>执行前确认</legend>
    <ol>{plan.currentVersion.topologicalOrder.map((key, index) => {
      const node = nodes.find((item) => item.key === key);
      if (!node) return null;
      const required = mandatory.includes(key);
      return <li key={key}>
        <label>
          <input type="checkbox" aria-label={`${node.title}执行前确认`} checked={selected.includes(key)}
            disabled={!editable || disabled || saving || required}
            onChange={(event) => change(event.target.checked ? [...selected, key] : selected.filter((item) => item !== key))} />
          <span>{index + 1}. {node.title}{required ? <small>必须确认</small> : null}</span>
        </label>
      </li>;
    })}</ol>
    {editable ? <>
      <p>保存将生成新的待批准版本；终点复核必须保留确认。</p>
      <div className="research-plan-approval-policy__actions">
        <button type="button" className="btn ghost" disabled={!dirty || saving || disabled} onClick={() => void save()}><Save size={15} aria-hidden="true" />{saving ? "保存中…" : "保存确认设置"}</button>
        <button type="button" className="research-plan-approval-policy__reset" title="撤销未保存选择" aria-label="撤销未保存选择" disabled={!dirty || saving || disabled} onClick={() => change(baseline)}><Undo2 size={17} aria-hidden="true" /></button>
      </div>
      {dirty ? <p className="research-plan-approval-policy__pending" role="status">确认设置尚未保存，暂不能批准或修订计划。</p> : null}
    </> : <p>当前计划仅可查看确认设置。</p>}
    {error ? <p className="research-plan-approval-policy__error" role="alert">{error}</p> : null}
  </fieldset>;
}
