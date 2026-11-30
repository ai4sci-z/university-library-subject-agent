import { Link } from "react-router";

export function About() {
  return <>
    <section className="page-banner">
      <div className="container">
        <span>ABOUT US</span>
        <h1>关于我们</h1>
        <p>面向高校图书馆的学科资源与智能研究支持平台</p>
      </div>
    </section>
    <section className="container page-content detail-page">
      <div className="detail-section">
        <b>平台定位</b>
        <p>学科智能体服务聚合高校图书馆学科资源、学术活动、期刊导航、专家服务与智能问答能力，帮助师生更高效地发现资源、形成研究线索并沉淀学术工作流。</p>
      </div>
      <div className="detail-section">
        <b>服务原则</b>
        <p>平台优先使用可核验来源，不以故障数据冒充真实数据；涉及外部模型处理、论文资料解析和账号敏感操作时，均保留明确的用户确认与权限边界。</p>
      </div>
      <div className="detail-section" id="contact">
        <b>联系我们</b>
        <p>高校图书馆 · 学科服务部</p>
        <p>lib-service@university.edu.cn</p>
      </div>
      <Link className="detail-link" to="/">返回首页 →</Link>
    </section>
  </>;
}
