// 时效性事实闸门：模型参数内的“知识截止时间”不能回答“现在/最新/最先进”。
// 命中后必须先联网取证；取不到新鲜来源时，输出 Harness 会拒绝确定性结论。

const FRESHNESS_TERMS = /(?:现在|当前|目前|现阶段|最新|最先进|最强|第一|排名|截至|今日|今天|本周|本月|今年|最近|近期|刚刚|现任|仍然|还(?:能|可)|是否(?:可用|上线)|价格|版本号|发布时间|上线时间)/i;
const CORRECTION_TERMS = /(?:说错|答错|弄错|写错|错了|不对|你确定吗|重新(?:查|核实|检索)|复查|再核对|今年是\s*20\d{2}|怎么可以说|强词夺理)/i;
const RESEARCH_TERMS = /(?:详细|深入|系统|全面)?(?:调研|梳理|考察)(?:一?下)?|(?:详细|深入|系统|全面)研究(?:一?下)?|研究一?下|技术演进|发展脉络|演化路径|研究进展|研究现状|前沿进展|技术路线/i;
// “系统综述/文献综述”也可能只是被解释、比较的概念名词。只有出现明确的制作/调研
// 动作才进入昂贵且严格的一手来源路径，避免“比较系统综述与叙述性综述”被误路由。
const REVIEW_REQUEST_TERMS = /(?:做|写|生成|开展|完成|提供|整理|调研|梳理).{0,10}(?:文献|系统|学术)综述|(?:文献|系统|学术)综述(?:一?下|梳理|调研|写作|撰写)/i;
const NICHE_CONCEPT_TERMS = /(?:什么是|讲一?下|介绍一?下|解释一?下|领域(?:中|的)).{0,24}[a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*){1,}/i;

export function requiresFreshSources(question: string): boolean {
  return FRESHNESS_TERMS.test(question.trim()) || CORRECTION_TERMS.test(question.trim());
}

export function isCorrectionChallenge(question: string): boolean {
  return CORRECTION_TERMS.test(question.trim());
}

/** 明确要求调研/综述/技术演进时，必须检索学术或官方一手资料，不能用泛化本地条目拼答案。 */
export function requiresResearchSources(question: string): boolean {
  const text = question.trim();
  return RESEARCH_TERMS.test(text) || REVIEW_REQUEST_TERMS.test(text) || NICHE_CONCEPT_TERMS.test(text);
}

export interface FreshEvidenceCandidate {
  title: string;
  url: string;
  snippet: string;
}

/** 研究型追问只用原始主题构造检索词，避免把“详细调研一下它的演进”这类泛词带入排序。 */
export function buildResearchSearchQuery(effectiveQuestion: string): string {
  const topic = effectiveQuestion.split("\n", 1)[0]!.replace(/^(?:请)?(?:讲|说|介绍|解释|分析)(?:一?下)?/i, "").trim();
  const latinPhrases = topic.match(/[a-z][a-z0-9]*(?:[\s-]+[a-z][a-z0-9]*)+/gi) ?? [];
  const focus = latinPhrases.sort((left, right) => right.length - left.length)[0]?.trim() || topic;
  return RESEARCH_TERMS.test(effectiveQuestion)
    ? `${focus} 技术演进 survey evolution arxiv`
    : `${focus} academic survey arxiv official`;
}

/** arXiv 新式编号 YYMM.xxxxx 自带提交年月；显式写入证据，避免弱模型猜错年代。 */
export function evidenceYearHints(candidates: FreshEvidenceCandidate[]): number[] {
  const years = new Set<number>();
  for (const item of candidates) {
    for (const raw of `${item.title} ${item.snippet}`.match(/\b20\d{2}\b/g) ?? []) years.add(Number(raw));
    const arxiv = item.url.match(/arxiv\.org\/(?:abs|pdf)\/(\d{2})(\d{2})\./i);
    if (arxiv) years.add(2000 + Number(arxiv[1]));
  }
  return [...years].sort();
}

export function evidenceTrace(item: FreshEvidenceCandidate): string {
  const arxiv = item.url.match(/arxiv\.org\/(?:abs|pdf)\/(\d{2})(\d{2})\.([0-9]+)/i);
  return arxiv
    ? `${item.title}（arXiv:${arxiv[1]}${arxiv[2]}.${arxiv[3]}；提交年份 ${2000 + Number(arxiv[1])}）`
    : item.title;
}

const AUTHORITATIVE_HOSTS = [
  "qwenlm.github.io", "aliyun.com", "alibabacloud.com", "modelscope.cn",
  "openai.com", "anthropic.com", "deepmind.google", "ai.google", "mistral.ai",
  "zhipuai.cn", "bigmodel.cn", "siliconflow.cn", "paddlepaddle.org.cn",
  "huggingface.co", "arxiv.org", "aclanthology.org", "openreview.net",
  "proceedings.iclr.cc", "papers.nips.cc", "openaccess.thecvf.com",
  "ieee.org", "dl.acm.org", "springer.com", "sciencedirect.com", "nature.com",
  "developer.nvidia.com"
];

/**
 * 当前事实只接受可追责的一手来源。新闻转载、自媒体和本地知识库可以提供线索，
 * 但不能证明“最新/第一/现任/价格”等会变化的结论。
 */
export function isAuthoritativeFreshSource(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (/\.(?:gov|gov\.cn|edu|edu\.cn|ac\.cn)$/.test(host)) return true;
    if (/^(?:docs|developer|developers|help|support)\./.test(host)) return true;
    return AUTHORITATIVE_HOSTS.some((trusted) => host === trusted || host.endsWith(`.${trusted}`));
  } catch {
    return false;
  }
}

export function selectAuthoritativeFreshEvidence(
  question: string,
  candidates: FreshEvidenceCandidate[]
): FreshEvidenceCandidate[] {
  const asciiEntities = [...new Set(question.toLowerCase().match(/[a-z][a-z0-9._-]{2,}/g) ?? [])]
    .filter((term) => !["api", "http", "https"].includes(term));
  // 纯中文问题此前没有任何主题相关性门槛：只要来自 PubMed/arXiv 等权威域名，
  // 其他学科的英文论文也会通过。没有跨语言检索/重排证据时宁可拒绝英文候选，
  // 也不能把“权威域名”误当成“与当前主题相关”。四字片段减少“研究/技术”等泛词误命中。
  const chineseTopicTerms = [...new Set((question.match(/[\u3400-\u9fff]{4,}/g) ?? [])
    .flatMap((run) => Array.from({ length: run.length - 3 }, (_, index) => run.slice(index, index + 4))))]
    .filter((term) => !["研究进展", "研究现状", "技术演进", "发展脉络", "前沿进展", "核心差异", "详细调研", "系统梳理"].includes(term));
  const seen = new Set<string>();
  return candidates.filter((item) => {
    if (!isAuthoritativeFreshSource(item.url)) return false;
    const haystack = `${item.title} ${item.url} ${item.snippet}`.toLowerCase();
    if (asciiEntities.length && !asciiEntities.every((term) => haystack.includes(term))) return false;
    if (!asciiEntities.length && chineseTopicTerms.length
      && !chineseTopicTerms.some((term) => haystack.includes(term))) return false;
    const arxivId = item.url.match(/(?:arxiv\.org\/(?:abs|pdf|html)|huggingface\.co\/papers)\/(\d{4}\.\d+)/i)?.[1];
    const identity = arxivId ? `arxiv:${arxivId}` : item.url.replace(/[?#].*$/, "").replace(/\/$/, "");
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export function freshnessInstruction(required: boolean, freshEvidenceCount: number, asOf = new Date(), correction = false): string {
  if (!required) return "";
  const date = asOf.toISOString().slice(0, 10);
  const correctionRule = correction
    ? "这是纠错轮次：上一轮回答不是证据，必须抛弃原结论后重新复查；开头先明确说明上一轮是否有误，有误就直接道歉并更正，禁止维护未经证实的旧答案。"
    : "";
  return freshEvidenceCount > 0
    ? `【时效性事实约束】今天是 ${date}。${correctionRule}该问题询问当前/最新事实，只能依据<联网结果>中的权威一手来源作确定性回答；必须区分发布日期与事件发生日，不得把搜索摘要中的未知信息补写成事实，不得杜撰型号、排名、会议或年份。`
    : `【时效性事实约束】今天是 ${date}。${correctionRule}该问题询问当前/最新事实，但本次没有取得可核验的联网来源。必须明确回答“暂时无法核验当前信息”，不得凭训练记忆猜测具体型号、排名、发布日期或性能对比。`;
}

export function researchInstruction(required: boolean, evidenceCount: number): string {
  if (!required) return "";
  return evidenceCount > 0
    ? "【研究型问题约束】本轮必须围绕用户原始主题和本轮具体要求回答，只依据<联网结果>中的论文、官方技术报告或研发机构一手材料说明概念或技术演进。若用户要求演进，则按可核验的时间/范式变化说明代表工作与局限；不得用名称相似但主题无关的资料填充，不得把搜索摘要未说明的细节补写成事实。"
    : "【研究型问题约束】本轮没有取得与原始主题直接相关的可核验论文或官方一手材料。必须明确说明暂时无法完成可靠调研，不得改答其他领域的‘技术演进’，也不得凭训练记忆编造论文、时间线或代表系统。";
}
