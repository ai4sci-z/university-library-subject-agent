import { Link } from "react-router";

// 用户安全隐私协议：服务条款与隐私条款合并版（正式上线前由甲方法务审定替换）。
export function Terms() {
  return <><section className="page-banner"><div className="container"><span>USER AGREEMENT</span><h1>用户安全隐私协议</h1><p>使用本平台前请仔细阅读以下条款</p></div></section>
    <section className="container page-content">
      <div className="detail-section"><b>1. 服务说明</b><p>本平台由高校图书馆运营，为在校师生提供学科资源检索、智能问答、期刊导航、学术活动与专家咨询等学术支持服务。</p></div>
      <div className="detail-section"><b>2. 账号与使用规范</b><p>账号仅限本人使用，请妥善保管密码。用户在平台内发布的评价、咨询与反馈内容应遵守法律法规与学术规范，不得包含侵权、虚假或不当信息。</p></div>
      <div className="detail-section"><b>3. 知识产权</b><p>平台聚合的文献、期刊与课程资源版权归原权利人所有，仅供学习研究使用；用户提交的学术成果信息版权归用户本人所有。</p></div>
      <div className="detail-section"><b>4. 智能问答免责</b><p>智能问答由人工智能模型生成，内容仅供参考，不构成学术结论；引用文献前请核对原文。</p></div>
      <div className="detail-section"><b>5. 信息收集与使用</b><p>平台收集注册信息（用户名、邮箱、身份类型、手机号）与使用记录（浏览、收藏、报名、咨询、问答会话），仅用于提供个人中心服务、审核流转、站内通知与服务改进，不向无关第三方出售或提供。</p></div>
      <div className="detail-section"><b>6. 存储与安全</b><p>数据存储于学校管理的服务器，密码加盐哈希保存，管理员亦无法查看明文。登录状态默认关闭浏览器后失效，勾选「保持登录」才会延长保留。</p></div>
      <div className="detail-section"><b>7. 你的权利</b><p>你可在个人中心查看、修改个人资料；如需删除账号或导出数据，可通过帮助中心联系学科服务团队。</p></div>
      <div className="detail-section"><b>8. 协议变更</b><p>平台可根据服务调整更新本协议，重大变更将通过站内通知告知。</p></div>
      <p className="auth-agreement"><Link to="/login">返回登录</Link></p>
    </section></>;
}
