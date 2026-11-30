import { FormEvent, useState } from "react";
import { Link } from "react-router";
import { api, canUseApi } from "@/lib/api";

// 找回密码 —— 「提交申请 → 管理员核实代重置」流程。
//
// 为什么不再让用户直接在这里设置新密码：原流程只凭「用户名 + 注册邮箱」就允许改密码，
// 而这两样都是半公开信息（邮箱印在名片、论文、通讯录里），等于任何知道你邮箱的人
// 都能接管你的账号。在接入邮件/短信验证码之前，安全的做法是把身份核验交给管理员人工完成。
// 甲方接入邮件服务后，这一页换回「验证码 + 设新密码」即可，路由与入口保持不变。
export function ForgotPassword() {
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState("");
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resetUrl, setResetUrl] = useState<string>();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canUseApi()) {
      setNotice("离线演示环境无法提交申请，请在完整环境中操作。");
      return;
    }
    setSubmitting(true);
    setNotice("");
    try {
      const result = await api.localAuth.resetPassword.mutate({ username, email });
      setDone(true);
      setResetUrl(result.resetUrl);
      setNotice(result.message ?? "如果账号信息匹配，我们会发送密码重置链接。");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "提交失败，请稍后重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <Link className="logo auth-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link>
        <h1>找回密码</h1>
        <p>填写用户名与注册邮箱，我们会向匹配的账号发送一次性重置链接</p>
        <label>用户名<input required minLength={2} value={username} onChange={(event) => setUsername(event.target.value)} placeholder="注册时使用的用户名" disabled={done} /></label>
        <label>注册邮箱<input required type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="注册时填写的邮箱" disabled={done} /></label>
        {notice ? <p className="auth-notice">{notice}</p> : null}
        {done
          ? <>{resetUrl ? <a className="btn primary full" href={resetUrl}>打开开发环境重置链接</a> : null}<p className="auth-switch">请检查邮箱。链接仅可使用一次，并会在短时间后失效。</p></>
          : <button className="btn primary full" disabled={submitting}>{submitting ? "正在提交…" : "发送重置链接"}</button>}
        <p className="auth-switch">想起密码了？<Link to="/login">返回登录</Link></p>
      </form>
    </section>
  );
}
