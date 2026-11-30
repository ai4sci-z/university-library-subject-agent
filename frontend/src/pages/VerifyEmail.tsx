import { FormEvent, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { api, canUseApi } from "@/lib/api";

type VerificationState = { message?: string; verificationUrl?: string; username?: string; email?: string };
export function VerifyEmail() {
  const [params] = useSearchParams();
  const state = useLocation().state as VerificationState | null;
  const token = params.get("token") ?? "";
  const [notice, setNotice] = useState(state?.message ?? (token ? "点击下方按钮完成邮箱验证。" : "请查收验证邮件。"));
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  async function verify() {
    if (!token || !canUseApi()) return;
    setSubmitting(true);
    try { const result = await api.localAuth.verifyEmail.mutate({ token }); setDone(true); setNotice(result.message); }
    catch (error) { setNotice(error instanceof Error ? error.message : "验证失败，请重新申请验证链接。"); }
    finally { setSubmitting(false); }
  }
  async function resend(event: FormEvent) {
    event.preventDefault();
    if (!state?.username || !state.email || !canUseApi()) return;
    const result = await api.localAuth.resendVerification.mutate({ username: state.username, email: state.email });
    setNotice(result.message);
  }
  return <section className="auth-page"><div className="auth-card">
    <Link className="logo auth-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link><h1>验证邮箱</h1><p className="auth-notice">{notice}</p>
    {token && !done ? <button className="btn primary full" onClick={verify} disabled={submitting}>{submitting ? "正在验证…" : "验证邮箱"}</button> : null}
    {state?.verificationUrl ? <a className="btn primary full" href={state.verificationUrl}>打开开发环境验证链接</a> : null}
    {!token && state?.username && state.email ? <form onSubmit={resend}><button className="btn secondary full">重新发送验证链接</button></form> : null}
    <p className="auth-switch">{done ? "验证完成，" : "已经验证？"}<Link to="/login">返回登录</Link></p>
  </div></section>;
}
