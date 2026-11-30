import { FormEvent, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useToast } from "@/hooks/useToast";
import { api, canUseApi } from "@/lib/api";
import { subjects } from "@/lib/constants";

export function Register() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const requestedRole = params.get("role");
  const registrationRole = requestedRole === "expert" ? "expert" : "user";
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [school, setSchool] = useState("");
  const [identity, setIdentity] = useState<"student" | "teacher" | "researcher" | "other">(
    registrationRole === "expert" ? "researcher" : "student"
  );
  const [phone, setPhone] = useState("");
  const [researchField, setResearchField] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [expertTitle, setExpertTitle] = useState("");
  const [expertInstitution, setExpertInstitution] = useState("");
  const [expertSubject, setExpertSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const [expertBio, setExpertBio] = useState("");
  const [agreed, setAgreed] = useState(false);
  const { showToast, toastNode } = useToast();
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!agreed) {
      showToast("请先勾选同意《用户安全隐私协议》");
      return;
    }
    if (password !== confirmPassword) {
      showToast("两次输入的密码不一致。");
      return;
    }
    setSubmitting(true);
    try {
      if (canUseApi()) {
        const base = { username, displayName, email, password, school, researchField, identity, phone: phone || undefined };
        const result = registrationRole === "expert"
          ? await api.localAuth.register.mutate({
              ...base,
              registrationRole: "expert",
              expertApplication: {
                title: expertTitle,
                institution: expertInstitution,
                subject: expertSubject,
                bio: expertBio || undefined,
                researchAreas: researchField ? [researchField] : [expertSubject]
              }
            })
          : await api.localAuth.register.mutate({ ...base, registrationRole: "user" });
        navigate("/verify-email", { state: { message: result.message, verificationUrl: result.verificationUrl, username, email, registrationRole } });
        return;
      } else {
        showToast("离线演示环境不创建真实账号，请连接服务端后注册。");
        return;
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "注册失败，请检查填写内容。");
    } finally {
      setSubmitting(false);
    }
  }

  if (requestedRole === "admin") {
    return <section className="auth-page register-page"><div className="auth-card">
      <Link className="logo auth-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link>
      <h1>管理员账号不开放注册</h1>
      <p>管理员账号只能由现有管理员在用户管理中授予。</p>
      <Link className="btn primary full" to="/login?role=admin">返回管理员登录</Link>
    </div></section>;
  }

  return (
    <section className="auth-page register-page">
      <form className="auth-card" onSubmit={submit}>
        <Link className="logo auth-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link>
        <h1>{registrationRole === "expert" ? "注册专家账号" : "注册账号"}</h1>
        <p>{registrationRole === "expert" ? "填写基础账号与专家入驻资料，审核通过后开通专家身份" : "填写个人信息，开启学术探索之旅"}</p>
        <label>姓名<input required value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder="您的真实姓名" /></label>
        <label>用户名<input required minLength={2} value={username} onChange={(event) => setUsername(event.target.value)} placeholder="用于登录的用户名" /></label>
        <label>所属院校<input value={school} onChange={(event) => setSchool(event.target.value)} placeholder="如：北京大学" /></label>
        <label>身份
          <select value={identity} onChange={(event) => setIdentity(event.target.value as typeof identity)}>
            <option value="student">学生</option>
            <option value="teacher">教师</option>
            <option value="researcher">研究人员</option>
            <option value="other">其他</option>
          </select>
        </label>
        <label>手机号<input value={phone} onChange={(event) => setPhone(event.target.value)} inputMode="numeric" pattern="1\d{10}" placeholder="11位手机号（选填）" /></label>
        <label>研究方向<input value={researchField} onChange={(event) => setResearchField(event.target.value)} placeholder="如：深度学习、自然语言处理" /></label>
        <label>邮箱地址<input required type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="用于登录和通知" /></label>
        {registrationRole === "expert" ? <fieldset className="auth-registration-section">
          <legend>专家入驻资料</legend>
          <label>职称<input required value={expertTitle} onChange={(event) => setExpertTitle(event.target.value)} placeholder="如：副教授、研究员" /></label>
          <label>所在机构<input required value={expertInstitution} onChange={(event) => setExpertInstitution(event.target.value)} placeholder="用于学校管理员核验" /></label>
          <label>所属学科<select value={expertSubject} onChange={(event) => setExpertSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((subject) => <option key={subject}>{subject}</option>)}</select></label>
          <label>学术简介<textarea value={expertBio} onChange={(event) => setExpertBio(event.target.value)} maxLength={4000} placeholder="简要说明研究经历与代表方向（选填）" /></label>
        </fieldset> : null}
        <label>设置密码<input required minLength={8} type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="至少8位字符" /></label>
        <label>确认密码<input required minLength={8} type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} placeholder="再次输入密码" /></label>
        {school || researchField ? <small>院校与研究方向将在个人资料模块保存；当前阶段先完成账号主链路。</small> : null}
        <button className="btn primary full" disabled={submitting}>{submitting ? "正在注册…" : "注册并验证邮箱"}</button>
        <label className="auth-agreement"><input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} /> 我已阅读并同意<Link to="/terms">《用户安全隐私协议》</Link></label>
        <p className="auth-switch">已有账号？<Link to={`/login?role=${registrationRole}`}>返回登录</Link></p>
      </form>
    {toastNode}</section>
  );
}
