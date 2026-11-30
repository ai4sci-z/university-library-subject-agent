export type ConversationTurn = {
  role: "user" | "assistant";
  content: string;
};

export type ResolvedConversationQuestion = {
  /** 用于检索、工具规划和意图识别的完整问题。 */
  effectiveQuestion: string;
  /** 当前问题是否必须依赖上文才能成立。 */
  contextDependent: boolean;
  /** 供诊断与测试定位的稳定原因码。 */
  reason: "standalone" | "elaboration" | "affirmation" | "reference" | "correction";
  /** 仅在依赖上文时注入模型的短会话记录。 */
  contextNote: string;
};

const ELABORATION = /^(?:请)?(?:再|更|继续|接着)?(?:详细|深入|具体|展开)(?:地)?(?:讲|说|解释|介绍|说明|分析|谈)(?:一?下|说|讲)?[吧。！!？?]*$/;
const CONTINUE = /^(?:请)?(?:继续|接着)(?:说|讲|解释|展开|介绍|分析)?(?:一?下)?[吧。！!？?]*$/;
const AFFIRMATION = /^(?:是的|对|对的|没错|嗯+|好|好的|可以|行)(?:，?就是这个|，?请继续)?[。！!？?]*$/;
const REFERENCE = /^(?:它|这个|这件事|上述内容|上面说的|前面说的|刚才说的).{0,36}$/;
// 指代不一定出现在句首。“详细调研一下他的技术演进”“分析该模型的架构”都必须
// 承接上一个实质主题，否则检索器只会拿“技术演进/架构”这类泛词召回无关资料。
// “他/她”在用户口语中也经常代指模型或技术；要求后接“的/如何/为何”等关系词，
// 避免把“其他方法”里的“他”误判为指代。
const EMBEDDED_REFERENCE = /(?:(?:它|他|她)(?:的|是|有|在|如何|为何|怎么|能否)|(?:该|这个|上述|前述)(?:模型|技术|领域|方法|工作|系统|概念|方向)|其(?:主要|核心|当前|现有)?(?:技术|发展|演进|架构|特点|局限|优势|应用|原理|方法|路线|能力|影响|历史|未来))/i;
const CORRECTION = /(?:你.{0,12}(?:说错|答错|弄错|写错|错了|不对)|(?:是不是|是否).{0,12}(?:错|不对)|(?:明显|显然).{0,12}(?:错|不对)|你确定吗|确定是.{0,12}吗|重新(?:查|核实|检索)|复查|再核对|今年是\s*20\d{2}|怎么可以说|我说的是你|强词夺理)/i;
const NON_TOPIC = /^(?:你好|您好|hi|hello|谢谢|感谢|再见|详细讲一下|继续|接着说|是的|对|好的|可以|嗯+)[。！!？?]*$/i;

function compact(text: string, maxChars: number) {
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function lastSubstantiveUserQuestion(turns: ConversationTurn[]) {
  return [...turns]
    .reverse()
    .find((turn) => turn.role === "user" && turn.content.trim().length > 1 && !NON_TOPIC.test(turn.content.trim()) && !CORRECTION.test(turn.content.trim()))
    ?.content.trim();
}

function buildContextNote(turns: ConversationTurn[]) {
  const transcript = turns.slice(-4).map((turn) => {
    const label = turn.role === "user" ? "用户" : "助手";
    return `${label}：${compact(turn.content, turn.role === "user" ? 240 : 360)}`;
  }).join("\n");
  return transcript
    ? `\n\n<会话承接 说明="仅用于解析本轮的省略、确认和指代，不是新的任务或资料。">\n${transcript}\n</会话承接>`
    : "";
}

/**
 * 用确定性规则解析高频省略追问，避免用一次额外 LLM 调用增加首字延迟和不确定性。
 * 原始问题仍按原文落库；effectiveQuestion 只服务检索、工具选择和当前轮提示词。
 */
export function resolveConversationQuestion(
  question: string,
  priorTurns: ConversationTurn[]
): ResolvedConversationQuestion {
  const text = question.trim();
  const topic = lastSubstantiveUserQuestion(priorTurns);
  if (!topic) return { effectiveQuestion: text, contextDependent: false, reason: "standalone", contextNote: "" };

  if (CORRECTION.test(text)) {
    return {
      effectiveQuestion: `${topic}\n纠错要求：用户质疑上一轮回答，必须丢弃上一轮结论并重新核验。用户指出：${text}`,
      contextDependent: true,
      reason: "correction",
      contextNote: "\n\n【纠错轮次】上一轮助手回答只是一项待核验说法，绝不能当作事实或检索证据。复查后应先明确说明上一轮是否有误；有误就直接承认并给出更正。"
    };
  }
  if (ELABORATION.test(text) || CONTINUE.test(text)) {
    return {
      effectiveQuestion: `${topic}\n追问要求：请在上一次回答基础上进一步详细、深入地说明。`,
      contextDependent: true,
      reason: "elaboration",
      contextNote: buildContextNote(priorTurns)
    };
  }
  if (AFFIRMATION.test(text)) {
    return {
      effectiveQuestion: `${topic}\n追问要求：用户确认继续讨论这个主题，请直接承接上文回答，不要再次询问主题。`,
      contextDependent: true,
      reason: "affirmation",
      contextNote: buildContextNote(priorTurns)
    };
  }
  if (REFERENCE.test(text) || EMBEDDED_REFERENCE.test(text)) {
    return {
      effectiveQuestion: `${topic}\n用户追问：${text}`,
      contextDependent: true,
      reason: "reference",
      contextNote: buildContextNote(priorTurns)
    };
  }
  return { effectiveQuestion: text, contextDependent: false, reason: "standalone", contextNote: "" };
}
