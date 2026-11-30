import { FormEvent, useState, type ReactNode, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router";
import { emitAuthChange, useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/useToast";
import { api, canUseApi, IS_DEMO_MODE, OAUTH_START_URL } from "@/lib/api";
import { mockLogin, storeSession } from "@/lib/auth";
import { roleSatisfiesLoginRequest, sanitizeReturnTo } from "@/lib/auth-navigation";
import type { UserRole } from "@/lib/constants";

const roles: readonly [Exclude<UserRole, "guest">, string, string, string][] = [
  ["user", "用户登录", "学生/教师账号", ""],
  ["expert", "专家登录", "专家账号", ""],
  ["admin", "管理员登录", "管理员/学科馆员账号", ""]
];

export function Login() {
  const navigate = useNavigate();
  const { isAuthed, user } = useAuth();
  const [params] = useSearchParams();
  const returnTo = sanitizeReturnTo(params.get("returnTo"));
  const requestedRole = params.get("role");
  const initialRole: Exclude<UserRole, "guest"> =
    requestedRole === "admin" || requestedRole === "expert" ? requestedRole : "user";
  // 只有现有会话满足入口角色时才自动回跳，避免普通用户在 /admin 与登录页之间循环。
  useEffect(() => {
    if (isAuthed && canUseApi() && roleSatisfiesLoginRequest(user?.role, initialRole)) {
      navigate(returnTo, { replace: true });
    }
  }, [initialRole, isAuthed, navigate, returnTo, user?.role]);
  const [role, setRole] = useState<Exclude<UserRole, "guest">>(initialRole);
  // 仅离线演示构建预填演示账号；正式构建不预填任何凭证
  const [username, setUsername] = useState(IS_DEMO_MODE ? (initialRole === "admin" ? "admin" : initialRole === "expert" ? "expert" : "user") : "");
  const [password, setPassword] = useState(IS_DEMO_MODE ? (initialRole === "admin" ? "Admin123!" : initialRole === "expert" ? "Expert123!" : "User12345!") : "");
  const [submitting, setSubmitting] = useState(false);
  const [remember, setRemember] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const { showToast, toastNode } = useToast();
  // 被其他设备顶下线后跳回登录页时（?reason=kicked），开门见山说明原因
  const [notice, setNotice] = useState(
    params.get("reason") === "kicked" ? "你的账号已在其他设备登录，本设备已自动退出。如需继续使用，请重新登录。" : ""
  );
  const currentRole = roles.find(([value]) => value === role) ?? roles[0];
  const oauthStatusQuery = useQuery({
    queryKey: ["auth", "oauth-status"],
    queryFn: () => api.auth.status.query(),
    enabled: canUseApi(),
    retry: 1,
    staleTime: 60_000
  });
  const oauthStatus = oauthStatusQuery.data as { enabled: boolean; provider: string } | undefined;

  function switchRole(nextRole: Exclude<UserRole, "guest">) {
    setRole(nextRole);
    setUsername(IS_DEMO_MODE ? (nextRole === "admin" ? "admin" : nextRole === "expert" ? "expert" : "user") : "");
    setPassword(IS_DEMO_MODE ? (nextRole === "admin" ? "Admin123!" : nextRole === "expert" ? "Expert123!" : "User12345!") : "");
    setNotice("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!agreed) {
      showToast("请先勾选同意《用户安全隐私协议》");
      return;
    }
    setSubmitting(true);
    setNotice("");
    try {
      let authenticatedRole = role;
      if (canUseApi()) {
        try {
          const result = await api.localAuth.login.mutate({ username, password, expectedRole: role });
          if (!("user" in result)) {
            navigate("/verify-login", { state: { message: result.message, verificationUrl: result.verificationUrl, remember, returnTo } });
            return;
          }
          authenticatedRole = result.user.role;
          storeSession(
            { id: String(result.user.id), name: result.user.name, role: result.user.role },
            result.token,
            remember
          );
        } catch (error) {
          if (!IS_DEMO_MODE) {
            showToast(error instanceof Error ? error.message : "登录失败，请核对账号和密码。");
            return;
          }
          mockLogin(role);
          showToast("当前为离线演示版本，暂不支持登录。");
        }
      } else {
        mockLogin(role);
      }
      emitAuthChange();
      // 直接登录仍回首页；由受保护动作触发时回到经过站内校验的原目标。
      void authenticatedRole;
      navigate(returnTo, { replace: true });
    } catch (error) {
      showToast(error instanceof Error ? error.message : "登录失败，请稍后重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <Link className="logo auth-logo" to="/">
          <span>✦</span><b>学科智能体服务</b>
        </Link>
        <h1>欢迎回来</h1>
        <p>选择身份后登录，继续探索学科知识服务</p>
        <div className="role-tabs">
          {roles.map(([value, label]) => (
            <button
              type="button"
              key={value}
              onClick={() => switchRole(value)}
              className={role === value ? "active" : ""}
              aria-pressed={role === value}
            >
              <b>{label}</b>
            </button>
          ))}
        </div>
        <label>
          用户名
          <input
            placeholder={role === "admin" ? "管理员/学科馆员账号" : role === "expert" ? "专家账号" : "学生/教师账号"}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </label>
        <label>
          密码
          <span className="pw-wrap"><input type={showPassword ? "text" : "password"} placeholder="输入密码" value={password} onChange={(event) => setPassword(event.target.value)} /><button type="button" className="pw-eye" aria-label={showPassword ? "隐藏密码" : "显示密码"} onClick={() => setShowPassword((value) => !value)}>{showPassword
  ? <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.7"/></svg>
  : <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2 12s3.6-6.5 10-6.5c2.2 0 4 .7 5.5 1.6M22 12s-3.6 6.5-10 6.5c-2.2 0-4-.7-5.5-1.6"/><path d="m4 20 16-16"/></svg>}</button></span>
        </label>
        <div className="auth-options auth-options-remember">
          <label><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)}  /> <span title="勾选后：关闭浏览器下次仍保持登录；不勾选：关闭浏览器即退出，需重新登录">保持登录</span></label>
          <Link to="/forgot-password">忘记密码</Link>
        </div>
        <div className="auth-options auth-options-agreement">
          <label className="auth-agreement"><input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} /> 我已阅读并同意<Link to="/terms">《用户安全隐私协议》</Link></label>
          <Link
            to={`/register?role=${role}`}
            onClick={(event) => {
              if (role !== "admin") return;
              event.preventDefault();
              showToast("管理员账号不开放自助注册，请由现有管理员在用户管理中授予。");
            }}
          >立即注册</Link>
        </div>
        {notice ? <p className="auth-notice">{notice}</p> : null}
        <button className="btn primary full" disabled={submitting}>{submitting ? "正在登录…" : "登录"}</button>
        <div className="auth-divider"><span>或使用第三方账号登录</span></div>
        <div className="mt-1 flex items-start justify-center gap-7">
          <ThirdPartyEntry
            label="微信"
            onClick={() => showToast("微信登录通道已预留，待开通微信开放平台凭证后启用。")}
            icon={<svg viewBox="0 0 24 24" width="22" height="22" fill="#09BB07" aria-hidden><path d="M9.2 4C5.6 4 2.7 6.4 2.7 9.4c0 1.7 1 3.2 2.4 4.2l-.6 1.9 2.2-1.1c.6.2 1.2.3 1.9.3h.5a4.6 4.6 0 0 1-.2-1.4c0-2.9 2.8-5.2 6.2-5.2h.4C14.9 5.7 12.3 4 9.2 4Zm-2.1 3.1a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Zm4.3 0a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Z"/><path d="M21.3 13.3c0-2.5-2.5-4.6-5.5-4.6s-5.5 2.1-5.5 4.6 2.5 4.6 5.5 4.6c.6 0 1.2-.1 1.7-.2l1.9.9-.5-1.6c1.4-.9 2.4-2.2 2.4-3.7Zm-7.4-.8a.8.8 0 1 1 0-1.5.8.8 0 0 1 0 1.5Zm3.8 0a.8.8 0 1 1 0-1.5.8.8 0 0 1 0 1.5Z"/></svg>}
          />
          <ThirdPartyEntry
            label="QQ"
            onClick={() => showToast("QQ 登录通道已预留，待开通 QQ 互联凭证后启用。")}
            icon={<svg viewBox="0 0 24 24" width="22" height="22" fill="#12B7F5" aria-hidden><path d="M12 2c-3.2 0-5.6 2.4-5.6 5.9 0 .6 0 1.3-.2 1.9-.6.6-1.5 1.9-1.9 3.2-.3 1.1-.1 1.9.3 2 .3.1.8-.3 1.2-.9.1.6.5 1.4 1 2-1 .4-1.7 1-1.7 1.7 0 1.2 2.2 2.2 6.9 2.2s6.9-1 6.9-2.2c0-.7-.7-1.3-1.7-1.7.5-.6.9-1.4 1-2 .4.6.9 1 1.2.9.4-.1.6-.9.3-2-.4-1.3-1.3-2.6-1.9-3.2-.2-.6-.2-1.3-.2-1.9C17.6 4.4 15.2 2 12 2Z"/></svg>}
          />
          <ThirdPartyEntry
            label="手机验证码"
            onClick={() => showToast("手机验证码登录已预留，待接入短信服务后启用。")}
            icon={<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#3F7CAC" strokeWidth="1.8" strokeLinecap="round" aria-hidden><rect x="7" y="2.8" width="10" height="18.4" rx="2.4"/><path d="M10.2 18.6h3.6"/><path d="M9.8 8h4.4M9.8 11h2.6"/></svg>}
          />
          <ThirdPartyEntry
            label="学校统一认证"
            onClick={() => {
              if (oauthStatus?.enabled) {
                window.location.assign(OAUTH_START_URL);
                return;
              }
              showToast("统一身份认证已就绪，待学校提供认证平台参数后启用。");
            }}
            icon={<svg viewBox="0 0 24 24" width="22" height="22" fill="#1288ee" aria-hidden><path d="M12 3 1.8 8.1 12 13.2l8.4-4.2v6h1.8V8.1L12 3Z"/><path d="M5.4 12.6v3.6c0 1.7 3 3.3 6.6 3.3s6.6-1.6 6.6-3.3v-3.6l-6.6 3.3-6.6-3.3Z"/></svg>}
          />
        </div>
        <p className="auth-switch"><Link to="/">暂不登录，以游客身份浏览</Link></p>
      </form>
    {toastNode}</section>
  );
}

function ThirdPartyEntry({ label, icon, onClick }: { label: string; icon: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={`${label}登录`} className="group flex w-20 flex-col items-center gap-2.5 border-0 bg-transparent p-0">
      <span className="flex h-11 w-11 items-center justify-center rounded-full border border-slate-200 bg-white shadow-sm transition group-hover:-translate-y-0.5 group-hover:border-sky-300 group-hover:shadow-md">
        {icon}
      </span>
      <small className="whitespace-nowrap text-xs leading-none text-slate-600">{label}</small>
    </button>
  );
}
