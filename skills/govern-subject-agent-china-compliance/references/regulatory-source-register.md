# China AI Compliance Source Register

Verified: 2026-08-24. Recheck official status before every launch or material model/data-flow change.

## Evidence Rules

1. Prefer the National Laws and Regulations Database, China NPC, State Council, CAC, SAMR/SAC, and
   TC260 official pages. Record the exact page, status, effective date, and verification date.
2. `LAW` includes laws, administrative regulations, and effective departmental rules. Cite exact
   articles before turning them into a product requirement.
3. `MANDATORY_STANDARD` is binding within its scope. `RECOMMENDED_STANDARD` and TC260 guidance are
   strong engineering/evaluation baselines but must not be described as statutes.
4. Consultation drafts, standards projects, news reports, expert interpretations, enforcement campaigns,
   and search summaries are watch items or interpretation aids, not independent legal obligations.
5. Write every matrix row as `official fact -> applicability analysis -> product control`. Do not let a
   product recommendation masquerade as quoted law.

## Effective Primary Sources

| Level | Source and official URL | Status | Project focus |
|---|---|---|---|
| LAW | [Cybersecurity Law amendment decision](http://www.npc.gov.cn/npc/c2/c30834/202510/t20251028_449048.html) | Adopted 2025-10-28; effective 2026-01-01 | Current network-operator duties, unlawful information handling, incident/security duties, and 2025 amendments. Use the consolidated current text for clause-level sign-off. |
| LAW | [Data Security Law](http://www.npc.gov.cn/c2/c30834/202106/t20210610_311888.html) | Effective 2021-09-01 | Data classification, full-lifecycle controls, risk monitoring, incident response, important/core data. |
| LAW | [Personal Information Protection Law](http://www.npc.gov.cn/npc/c2/c30834/202108/t20210820_313088.html) | Effective 2021-11-01 | Lawful basis, minimization, transparency, sensitive/minor data, processors, automated decisions, rights, impact assessments, cross-border processing. |
| LAW | [Network Data Security Management Regulations](https://www.gov.cn/zhengce/content/202409/content_6977766.htm) | State Council Order 790; effective 2025-01-01 | Current network-data processing, account rules, important data, platform duties, cross-border and incident controls. |
| RULE | [Interim Measures for Generative AI Services](https://www.gov.cn/zhengce/zhengceku/202307/content_6891752.htm) | Order 15; effective 2023-08-15 | Scope is services to the public in China; Articles 4, 7-15, 17 and 22 are central to content, data, user rights, complaints, assessment and filing. Internal research exclusion requires factual proof, not an authentication screen. |
| RULE | [Algorithm Recommendation Management Provisions](https://www.cac.gov.cn/2022-01/04/c_1642894606364259.htm) | Order 9; effective 2022-03-01 | Generated/synthetic and retrieval/filtering algorithms, content governance, user rights, public-opinion/social-mobilization security assessment and filing. |
| RULE | [Deep Synthesis Management Provisions](https://www.cac.gov.cn/2022-12/11/c_1672221949354811.htm) | Order 12; effective 2023-01-10 | Provider/technical-support roles, identity and content controls, model/data review, labels, security assessment and filing. |
| RULE | [AI-Generated Synthetic Content Labeling Measures](https://www.cac.gov.cn/2025-03/14/c_1743654684782215.htm) | Notice 2025 No. 2; effective 2025-09-01 | Explicit and implicit labels; text/media placement; copy/download/export; metadata; platform detection; agreements; unmarked-output records; filing materials. |
| RULE | [Network Information Content Ecosystem Governance Provisions](https://www.cac.gov.cn/2019-12/20/c_1578375159509309.htm) | Order 5; effective 2020-03-01 | Formal unlawful and harmful content duties, governance mechanisms, complaints and platform responsibility. |
| REGULATION | [Regulations on the Protection of Minors in Cyberspace](https://www.gov.cn/zhengce/content/202310/content_6911288.htm) | State Council Order 766; effective 2024-01-01 | Age-appropriate design, content, personal information, addiction prevention, complaints and platform duties. |
| RULE | [Provisions on Facilitating and Regulating Cross-Border Data Flows](https://www.cac.gov.cn/2024-03/22/c_1712776611775634.htm) | Order 16; effective 2024-03-22 | Important-data status, exemptions and thresholds, security assessment, standard contract/certification. Apply together with PIPL and current official Q&A. |

## Standards And Technical Baselines

| Level | Source and official URL | Status | Project focus |
|---|---|---|---|
| MANDATORY_STANDARD | [GB 45438-2025, AI-generated synthetic content labeling](https://std.samr.gov.cn/gb/search/gbDetailed?id=301E0388CB75788DE06397BE0A0AE1B4) | Mandatory, current; effective 2025-09-01 | Exact visible and metadata labeling behavior across text, image, audio, video, virtual scenes and files. |
| RECOMMENDED_STANDARD | [GB/T 45654-2025, basic security requirements for generative AI services](https://std.samr.gov.cn/gb/search/gbDetailed?id=33D40F1160BF5D92E06397BE0A0A5B93) | Recommended, current; effective 2025-11-01 | Corpus/source safety, generated-content safety, model security, management controls, evaluation methods and evidence expected in mature service governance. |
| SUPERSEDED_BASELINE | [TC260-003 technical document](https://www.tc260.org.cn/portal/article/2/20240301164054) | Historical technical baseline; use current GB/T 45654-2025 first | Useful only for provenance and old assessment comparison; do not present as the current national standard. |

## Applicability Questions That Require Human Sign-Off

- Is the operating entity providing generated content to the public in China, or only conducting a
  genuinely closed internal/research activity? Document users, admission criteria, contracts, and access.
- Which entity is the provider to users, and which entities are model/technical support or content
  distribution providers? API delegation does not erase the downstream product's obligations.
- Does the service have public-opinion properties or social mobilization capacity? Record the basis for
  algorithm filing and security-assessment decisions.
- Is any prompt, upload, retrieved text, identifier, telemetry, or artifact processed outside China or by
  an entity whose location is unknown? Complete the data map before relying on volume thresholds.
- Are minors likely or intended users? A university service can still include users under 18.
- Does a feature enter news, publishing, medical, education, public culture, or another separately
  regulated sector? Add sector counsel and licenses to the matrix.

## Watch Items

- Track consultation drafts and standards projects separately. For example, a 2026 consultation draft
  for revising Internet Information Service measures is not an effective rule until formally adopted.
- Track CAC filing announcements, official data-export Q&A, enforcement notices, and national-standard
  status changes. They can change evidence expectations without silently changing this repository.
- Re-verify every relay/provider after endpoint, model, corporate entity, processing region, retention,
  sub-processor, or terms changes. A successful API response is not compliance evidence.
