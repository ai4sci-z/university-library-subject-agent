// 提问意图判定与「逐轮相关性闸门」。
//
// 核心设计：**用户选中功能按钮或学科，表达的是偏好，不是每一句话都要套模板。**
//
// 反面例子（改造前的真实表现）：
//   选中「综述辅助」后，问「你好」被回以"研究背景与意义／主要研究脉络／现存争议与不足／未来方向"；
//   选中「医学」学科后，问「图书馆几点开门」被硬套循证医学视角。
//
// 正确做法是业界通行的 sticky preference + per-turn relevance gating：
//   偏好粘着保留（用户不用反复点），但每条提问单独判断这次是否适用——
//   适用就套用，不适用就安静绕过。判断过程用户看不见，他只会觉得"它懂我在问什么"。
//
// 判定用规则而非再调一次模型：规则即时、免费、结果稳定可复现；
// 多一次模型调用会让首字多等一两秒，还会引入新的不确定性。

export type IntentKind = "greeting" | "plain" | "feature";

export interface IntentResult {
  kind: IntentKind;
  /** 本轮实际生效的功能。用户选了但本轮不适用时为 undefined */
  feature?: string;
  /** 本轮是否套用学科视角约束 */
  applySubject: boolean;
  /** 拼进系统提示词的行为指令 */
  guide: string;
  /** 记进运行台账，便于事后核对判定是否合理 */
  reason: string;
  /** 该意图允许的输出上限（tokens）。小参数模型不遵守提示词里的字数要求，只能给物理上限 */
  maxTokens: number;
}

const GREETING = /^(你好|您好|hi|hello|嗨|哈喽|在吗|在不在|早上好|下午好|晚上好|谢谢|感谢|辛苦|再见|拜拜|测试|试试)[\s！!。~,，.？?]*$/i;
const VAGUE = /^(帮帮我|帮我|怎么办|回答我|说说|讲讲|继续|嗯+|哦+|好的|行|可以|.{0,3})[\s！!。~?？,，.]*$/;

// 事务性提问：问的是图书馆怎么用，不是学术问题。
// 这类提问既不该套功能模板，也不该套学科视角。
const ADMINISTRATIVE = /借书|还书|续借|开放时间|几点|营业|怎么注册|忘记密码|登录不了|校园卡|一卡通|座位|自习|占座|复印|打印|WiFi|网费|门禁|失物/;

// 概念型提问：「什么是 X」「X 是什么」。这类要的是解释，不是综述报告。
const DEFINITIONAL = /^(什么是|啥是|何谓|请?解释)|是什么[?？]?$|的定义|怎么理解|通俗.{0,4}讲/;

// 每个功能的适用判据：命中即认为这条提问确实要用这个功能。
// 判据宽松一些没关系——用户毕竟主动选了；关键是把明显不适用的挡掉。
const FEATURE_APPLICABILITY: Record<string, { needsUserText?: boolean; topical: RegExp }> = {
  综述辅助: { topical: /综述|研究|文献|进展|现状|脉络|议题|理论|方法|领域|学界|前沿|争议/ },
  选题研判: { topical: /选题|题目|方向|课题|可行|创新|开题|研究问题|切入点/ },
  大纲梳理: { topical: /大纲|框架|结构|章节|提纲|目录|怎么写|如何组织|安排/ },
  文稿润色: { needsUserText: true, topical: /润色|改写|修改|表达|通顺|语言|文字/ },
  格式校验: { needsUserText: true, topical: /格式|排版|标点|规范|参考文献|引用格式|编号/ },
  引注核查: { needsUserText: true, topical: /引注|引用|参考文献|出处|文献对应|核对/ }
};

// 用户是否在提问里带了待处理的文本。润色、格式校验、引注核查没有原文就无从下手。
function containsUserText(question: string): boolean {
  if (question.length > 120) return true;                       // 长段落，多半是粘贴的原文
  if (/[：:]\s*["“'']/.test(question)) return true;              // 「请润色："..."」
  if (/\n/.test(question.trim())) return true;                   // 多行输入
  return false;
}

const GUIDES = {
  greeting:
    "用户只是在打招呼或寒暄。用一两句自然、亲切的话回应，并简单说明你能帮忙查学科资源、期刊、专家、学术活动，或做综述、选题、大纲等学术写作辅助。"
    + "严禁套用任何结构化模板，不要分点，不要出现「研究背景」「研究脉络」这类标题，总长不超过 80 字。",
  vague:
    "用户的意图不明确。用一两句话礼貌追问他具体想了解什么，可举两三个例子帮他把问题说清楚。"
    + "不要凭猜测长篇作答，不要套用任何结构化模板，总长不超过 100 字。",
  administrative:
    "这是关于图书馆服务怎么用的事务性问题。直接、简短地把办理方式说清楚（在哪办、需要什么、大概多久）。"
    + "不要套用学术综述结构，不要引入学科方法论。若知识库材料里有明确规定就依据它作答，没有就说明请以馆内公告为准。",
  plain:
    "这是一个普通的知识性提问。直接、清晰地把问题本身回答好：先一句话给出核心答案，再用两三段或几个要点展开。"
    + "严禁套用综述模板——不要出现「研究背景与意义」「主要研究脉络」「现存争议与不足」「未来方向」这类固定小标题，"
    + "除非用户明确要求做综述。回答控制在 500 字以内，说清即止，不要为了凑篇幅而重复。"
} as const;

/**
 * @param preferredFeature 用户在界面上选中的功能（偏好，非强制）
 * @param preferredSubject 用户选中的学科（偏好，非强制）；未选学科专业版时传 undefined
 */
export function detectIntent(
  question: string,
  preferredFeature?: string,
  featureGuides?: Record<string, string>,
  preferredSubject?: string
): IntentResult {
  const text = question.trim();

  // ① 寒暄：一律绕过功能与学科
  if (GREETING.test(text)) {
    return { kind: "greeting", applySubject: false, guide: GUIDES.greeting, reason: "寒暄或致谢，已绕过功能与学科约束", maxTokens: 120 };
  }

  // ② 意图不明：追问澄清，同样绕过
  if (VAGUE.test(text)) {
    return { kind: "plain", applySubject: false, guide: GUIDES.vague, reason: "意图不明，追问澄清", maxTokens: 160 };
  }

  // ③ 事务性提问：问的是图书馆怎么用，不该套学科视角，也不该套功能模板
  if (ADMINISTRATIVE.test(text)) {
    return { kind: "plain", applySubject: false, guide: GUIDES.administrative, reason: "图书馆事务性问题，已绕过功能与学科约束", maxTokens: 600 };
  }

  // ④ 用户选了功能 → 判断这条提问是否真的适用
  if (preferredFeature) {
    const rule = FEATURE_APPLICABILITY[preferredFeature];
    const topical = rule ? rule.topical.test(text) : true;
    // 「什么是 X」这类概念问答，即使选了综述辅助也不该出五段式报告
    const conceptual = DEFINITIONAL.test(text);
    const textReady = rule?.needsUserText ? containsUserText(text) : true;

    if (topical && !conceptual && textReady) {
      return {
        kind: "feature",
        feature: preferredFeature,
        applySubject: Boolean(preferredSubject),
        guide: featureGuides?.[preferredFeature] ?? "",
        reason: `选中「${preferredFeature}」且本轮适用`,
        maxTokens: 6000
      };
    }

    // 需要原文但用户没给 → 请他粘贴，而不是凭空编一段来润色
    if (rule?.needsUserText && !textReady) {
      return {
        kind: "plain",
        applySubject: false,
        guide: `用户选择了「${preferredFeature}」，但这次没有提供需要处理的原文。`
          + "请用一两句话请他把待处理的文字粘贴过来，并说明你会怎么处理。绝对不要自行编造一段文字去处理。",
        reason: `选中「${preferredFeature}」但本轮未提供原文，改为请求原文`,
        maxTokens: 160
      };
    }

    // 选了功能但这条提问用不上 → 安静绕过，正常回答
    return {
      kind: "plain",
      applySubject: Boolean(preferredSubject) && !conceptual,
      guide: GUIDES.plain,
      reason: conceptual
        ? `选中「${preferredFeature}」但本轮是概念型提问，已绕过功能模板`
        : `选中「${preferredFeature}」但本轮提问与之无关，已绕过功能模板`,
      maxTokens: 2000
    };
  }

  // ⑤ 没选功能：普通提问。学科视角在学术性提问下仍然生效
  return {
    kind: "plain",
    applySubject: Boolean(preferredSubject),
    guide: GUIDES.plain,
    reason: "普通知识性提问",
    maxTokens: 2000
  };
}
