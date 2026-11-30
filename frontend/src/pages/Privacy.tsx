import { Link } from "react-router";

export function Privacy() {
  return <>
    <section className="page-banner">
      <div className="container">
        <span>PRIVACY POLICY</span>
        <h1>隐私政策</h1>
        <p>说明平台如何处理账号、资源检索与研究工作区相关数据</p>
      </div>
    </section>
    <section className="container page-content detail-page">
      <div className="detail-section">
        <b>数据使用范围</b>
        <p>平台仅围绕学科资源服务、账号会话、安全审计、用户反馈、论文工作区和必要的系统运维处理数据。未经授权的论文材料不会用于公开展示。</p>
      </div>
      <div className="detail-section">
        <b>外部模型处理</b>
        <p>当论文摘要、智能问答或研究辅助功能需要调用外部模型时，页面会按功能场景展示必要提示；涉及文献正文外发的任务需要用户明确确认。</p>
      </div>
      <div className="detail-section" id="account-security">
        <b>账号安全</b>
        <p>平台采用会话隔离、角色权限和必要的登录态校验保护用户数据。建议不要共享账号，并在公共设备使用后主动退出登录。</p>
      </div>
      <Link className="detail-link" to="/terms">查看用户安全隐私协议 →</Link>
    </section>
  </>;
}
