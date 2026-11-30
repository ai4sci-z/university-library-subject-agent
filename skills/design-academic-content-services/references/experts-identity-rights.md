# 专家身份、公开档案与内容权利

## 目录

1. 专家档案状态
2. 身份绑定
3. 公开字段与服务
4. 内容权利
5. 链接与撤回
6. 一手参考

## 专家档案状态

- `public_unclaimed`：公开资料档案 · 暂未入驻；可收录领域重要学者，但无咨询、本人发布或平台认证标。
- `claim_pending`：认领处理中；公共页面仍按未入驻展示。
- `bound`：已与真实平台账号绑定；咨询还需满足独立机构身份保证等级。
- `disputed` / `opted_out` / `archived`：争议、停止处理或归档；立即隐藏敏感字段与咨询入口。

专家按 13 学科组织，无额外内容子类型。详情包括姓名、规范化机构/ROR、职称、研究方向、简介、代表成果、项目/获奖、机构主页、个人学术主页、ORCID、来源和最后核验时间；每个字段保留来源断言。

## 身份绑定

- ORCID 必须通过 OAuth 获取，不能靠手填；它证明账号控制，不等于现实身份核验。
- 平台入驻至少再使用校方 SSO、机构邮箱挑战或人工机构复核。
- profile、source assertion、identity binding、claim、change request、correction/opt-out 分表并做版本 CAS。
- 已绑定专家修改姓名、职称、机构和头像进入变更申请；研究简介可标“本人提供”。
- 只有 active binding + 足够 assurance 的专家才能接收/回复咨询；管理员不能伪造专家发言。

## 公开字段与服务

公共 DTO 不返回 userId、邮箱、电话、claim 进度、验证证据或 OAuth token。机构/个人主页使用经过核验的 HTTPS 链接。影响力数字必须说明口径和更新时间；没有权威口径时不用一个大徽标制造排名背书。

## 内容权利

资源版本的权利按动作记录：metadata、link、embed、thumbnail、preview cache、fulltext store、download、stream、model process。`unknown` 全部默认 false，只有 metadata 和官方链接可单独放行。

- 订阅资源默认跳转官方或校园代理，不复制全文。
- 图书馆法定例外不能外推为公网全文。
- CC 内容保存精确许可证版本与 TASL；图片、正文、视频、字幕分别判断。
- 新闻事实可摘要，但原文表达、摄影和视频仍需授权。
- 更正/撤稿保留醒目标识和通知链接；撤稿内容不作为默认支持性证据。
- 权利到期/撤销先禁资产，再失效索引、摘要、embedding 和 Agent context；旧 worker 提交必须 CAS 失败。

## 链接与撤回

链接检查区分 healthy、restricted/paywall、missing、withdrawn、degraded、security_blocked。SSRF 防护、HTTPS、有限重定向、无用户 cookie/Authorization；200 只代表可访问，不代表可复制。内容 hash 变化创建新版本，不覆盖历史证据。

## 一手参考

- [ORCID 不提供身份保证](https://support.orcid.org/hc/en-us/articles/360006972413-Does-an-ORCID-iD-assure-my-identity)
- [ORCID OAuth](https://info.orcid.org/documentation/api-tutorials/api-tutorial-get-and-authenticated-orcid-id/)
- [ROR](https://ror.org/about/)：机构规范标识。
- [个人信息保护法](https://www.npc.gov.cn/npc/c2/c30834/202108/t20210820_313088.html)
- [著作权法](https://www.npc.gov.cn/c2/c30834/202011/t20201119_308796.html)
- [信息网络传播权保护条例](https://xzfg.moj.gov.cn/front/law/detail?LawID=167&Query=%E4%BF%A1%E6%81%AF%E5%8F%8A)
- [Creative Commons Licenses](https://creativecommons.org/share-your-work/use-remix/cc-licenses/)
- [Crossmark](https://crossref.org/services/crossmark)
