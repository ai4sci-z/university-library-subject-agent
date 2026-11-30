import { FormEvent, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, canUseApi } from "@/lib/api";
export function ResetPassword() {
  const [params] = useSearchParams(); const token = params.get("token") ?? "";
  const [password, setPassword] = useState(""); const [confirm, setConfirm] = useState("");
  const [notice, setNotice] = useState(token ? "" : "重置链接缺少令牌。"); const [done, setDone] = useState(false); const [submitting, setSubmitting] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (password !== confirm) return setNotice("两次输入的密码不一致。"); if (!token || !canUseApi()) return; setSubmitting(true);
    try { const result = await api.localAuth.confirmPasswordReset.mutate({ token, newPassword: password }); setDone(true); setNotice(result.message); }
    catch (error) { setNotice(error instanceof Error ? error.message : "重置失败，请重新申请链接。"); } finally { setSubmitting(false); }
  }
  return <section className="auth-page"><form className="auth-card" onSubmit={submit}>
    <Link className="logo auth-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link><h1>设置新密码</h1>
    {!done ? <><label>新密码<input required minLength={8} maxLength={128} type="password" value={password} onChange={e => setPassword(e.target.value)} /></label><label>确认新密码<input required minLength={8} maxLength={128} type="password" value={confirm} onChange={e => setConfirm(e.target.value)} /></label><button className="btn primary full" disabled={!token || submitting}>{submitting ? "正在重置…" : "确认重置密码"}</button></> : null}
    {notice ? <p className="auth-notice">{notice}</p> : null}<p className="auth-switch"><Link to="/login">返回登录</Link></p>
  </form></section>;
}
