import { useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { emitAuthChange } from "@/hooks/useAuth";
import { api, canUseApi } from "@/lib/api";
import { storeSession } from "@/lib/auth";
import { sanitizeReturnTo } from "@/lib/auth-navigation";

type RiskState = { message?: string; verificationUrl?: string; remember?: boolean; returnTo?: string };
export function VerifyLogin() {
  const [params] = useSearchParams(); const token = params.get("token") ?? "";
  const state = useLocation().state as RiskState | null; const navigate = useNavigate();
  const [notice, setNotice] = useState(state?.message ?? (token ? "点击下方按钮确认本次登录。" : "请查收二次验证邮件。"));
  const [submitting, setSubmitting] = useState(false);
  async function verify() {
    if (!token || !canUseApi()) return; setSubmitting(true);
    try { const result = await api.localAuth.completeRiskyLogin.mutate({ token }); storeSession({ id: String(result.user.id), name: result.user.name, role: result.user.role }, result.token, state?.remember); emitAuthChange(); navigate(sanitizeReturnTo(state?.returnTo), { replace: true }); }
    catch (error) { setNotice(error instanceof Error ? error.message : "二次验证失败，请重新登录。"); setSubmitting(false); }
  }
  return <section className="auth-page"><div className="auth-card"><Link className="logo auth-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link><h1>确认本次登录</h1><p className="auth-notice">{notice}</p>
    {token ? <button className="btn primary full" onClick={verify} disabled={submitting}>{submitting ? "正在确认…" : "确认并登录"}</button> : null}
    {state?.verificationUrl ? <a className="btn primary full" href={state.verificationUrl}>打开开发环境验证链接</a> : null}
    <p className="auth-switch"><Link to="/login">返回登录</Link></p></div></section>;
}
