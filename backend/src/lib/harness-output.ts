// Agent Harness 输出边界：模型终稿、引用与工具返回在离开服务端前统一校验。
// 这里不依赖 prompt，也不重试/循环调用模型；结果可组合、可测试、可观测。
import { citationSourceSchema, sourceId, type CitationSource } from "./source-contract.js";

export interface HarnessCitation {
  documentId?: number;
  title: string;
  url?: string;
  source?: CitationSource;
}

export type HarnessIssueCode =
  | "html_escaped" | "markdown_image_removed" | "unsafe_link_removed"
  | "empty_answer" | "duplicate_block_removed"
  | "fresh_evidence_missing" | "implausible_future_year"
  | "research_evidence_missing"
  | "research_year_unsupported" | "research_entity_unsupported"
  | "correction_not_addressed"
  | "search_operational_noise_removed"
  | "inline_repeat_removed"
  | "citation_invalid" | "citation_deduplicated" | "citation_source_mismatch" | "citation_reference_missing"
  | "answer_truncated" | "model_length_limit";

export interface HarnessIssue {
  code: HarnessIssueCode;
  severity: "info" | "warning" | "critical";
  count: number;
}

export interface HarnessOutputResult {
  answer: string;
  citations: HarnessCitation[];
  action: "pass" | "sanitize" | "replace";
  truncation: "none" | "model_limit" | "harness_limit";
  issues: HarnessIssue[];
  validationCode: string;
  metrics: {
    originalChars: number;
    finalChars: number;
    inputCitations: number;
    outputCitations: number;
    issueCount: number;
  };
}

interface ValidateOutputInput {
  answer: string;
  citations: HarnessCitation[];
  allowedCitationUrls?: string[];
  finishReason?: string | null;
  maxChars?: number;
  /** 当前/最新类问题必须有本轮联网证据；本地知识库引用不能冒充新鲜来源。 */
  requireFreshEvidence?: boolean;
  freshEvidenceCount?: number;
  /** 调研/综述类问题必须有学术论文或官方技术材料。 */
  requireResearchEvidence?: boolean;
  researchEvidenceCount?: number;
  researchEvidenceText?: string;
  researchEvidenceYears?: number[];
  researchEvidenceItems?: { title: string; snippet: string; year?: number }[];
  currentYear?: number;
  correctionRequested?: boolean;
  /** 已取得充分联网证据时，禁止模型把内部引擎降级状态复述给普通用户。 */
  suppressSearchOperationalNoise?: boolean;
}

const DEFAULT_MAX_CHARS = 24_000;
const EMPTY_FALLBACK = "本次回答未生成有效内容，请重新提问；也可以补充研究对象、时间范围或希望采用的分析角度。";

function addIssue(map: Map<HarnessIssueCode, HarnessIssue>, code: HarnessIssueCode, severity: HarnessIssue["severity"], count = 1) {
  const existing = map.get(code);
  if (existing) existing.count += count;
  else map.set(code, { code, severity, count });
}

/** 只允许可公开访问的 http(s) URL；拒绝凭据、环回/私网/本地域名。 */
export function isSafePublicUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
    if (host === "::1" || host === "0.0.0.0" || host === "169.254.169.254") return false;
    const parts = host.split(".").map(Number);
    if (parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
      const [a, b] = parts;
      if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b! >= 16 && b! <= 31)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeMarkdown(answer: string, issues: Map<HarnessIssueCode, HarnessIssue>): string {
  let text = answer;
  text = text.replace(/<\/?[a-z][^>]*>/gi, (tag) => {
    addIssue(issues, "html_escaped", "critical");
    return tag.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  });
  text = text.replace(/!\[([^\]]*)\]\((?:\\.|[^)])*\)/g, (_whole, alt: string) => {
    addIssue(issues, "markdown_image_removed", "critical");
    return alt.trim() ? `（图片已移除：${alt.trim().slice(0, 80)}）` : "（外部图片已移除）";
  });
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g, (_whole, label: string, url: string) => {
    if (isSafePublicUrl(url)) return `[${label}](${url})`;
    addIssue(issues, "unsafe_link_removed", "critical");
    return label;
  });
  return text;
}

/** 流式草稿只做输出侧安全清理；结构/引用/长度在终稿阶段统一处理。 */
export function sanitizeHarnessDraft(value: string): string {
  // 草稿会跨多个 SSE delta 重新拼接。即使单片内的 Markdown 尚未闭合，也必须
  // 中和图片起始符和 HTML 尖括号，避免后续分片补全后触发浏览器外部请求。
  // 权威终稿随后通过 replace 恢复经过完整校验的正常标点与 Markdown。
  return sanitizeMarkdown(value, new Map())
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("!", "！");
}

function removeDuplicateBlocks(answer: string, issues: Map<HarnessIssueCode, HarnessIssue>): string {
  const blocks = answer.split(/\n\s*\n/);
  const seen = new Set<string>();
  const kept: string[] = [];
  let removed = 0;
  for (const block of blocks) {
    const fingerprint = block.replace(/\s+/g, " ").trim().toLocaleLowerCase("zh-CN");
    if (fingerprint.length >= 4 && seen.has(fingerprint)) { removed += 1; continue; }
    if (fingerprint.length >= 4) seen.add(fingerprint);
    kept.push(block.trim());
  }
  if (removed) addIssue(issues, "duplicate_block_removed", "warning", removed);
  return kept.filter(Boolean).join("\n\n");
}

function removeInlineRepetition(answer: string, issues: Map<HarnessIssueCode, HarnessIssue>): string {
  let removed = 0;
  // 小模型故障时常以“同一句|同一句|同一句”方式循环，空行级去重抓不到。
  const cleaned = answer.replace(/([^|。！？\n]{4,160})(?:\s*[|。！？]\s*\1){2,}/g, (whole, unit: string) => {
    removed += Math.max(1, whole.length - unit.length);
    return unit;
  });
  if (removed) addIssue(issues, "inline_repeat_removed", "warning", removed);
  return cleaned;
}

function removeSearchOperationalNoise(answer: string, issues: Map<HarnessIssueCode, HarnessIssue>): string {
  let removed = 0;
  const cleaned = answer.replace(
    /(?:^|\n)\s*[（(][^）)\n]{0,160}(?:(?:检索|搜索)引擎[^）)\n]{0,80}(?:受限|超时|降级)|仅依据[^）)\n]{0,80}(?:实际返回|可核验))[^）)\n]{0,160}[）)]\s*(?=\n|$)/g,
    () => { removed += 1; return ""; }
  );
  if (removed) addIssue(issues, "search_operational_noise_removed", "info", removed);
  return cleaned;
}

function validateCitations(
  input: HarnessCitation[], allowedCitationUrls: string[] | undefined,
  issues: Map<HarnessIssueCode, HarnessIssue>
): { citations: HarnessCitation[]; indexMap: Map<number, number> } {
  const allowed = allowedCitationUrls ? new Set(allowedCitationUrls.filter(isSafePublicUrl).map((url) => new URL(url).href)) : null;
  const output: HarnessCitation[] = [];
  const identities = new Map<string, number>();
  const indexMap = new Map<number, number>();
  input.forEach((citation, originalIndex) => {
    const title = typeof citation?.title === "string" ? citation.title.replace(/\s+/g, " ").trim().slice(0, 255) : "";
    const documentId = citation?.documentId;
    const validDocumentId = documentId === undefined || (Number.isInteger(documentId) && documentId > 0);
    const rawUrl = typeof citation?.url === "string" && citation.url.trim() ? citation.url.trim() : undefined;
    if (!title || !validDocumentId || (rawUrl && !isSafePublicUrl(rawUrl))) {
      addIssue(issues, "citation_invalid", "warning");
      return;
    }
    const url = rawUrl ? new URL(rawUrl).href : undefined;
    if (url && allowed && !allowed.has(url)) {
      addIssue(issues, "citation_source_mismatch", "critical");
      return;
    }
    const parsedSource = citationSourceSchema.safeParse(citation.source);
    if (citation.source !== undefined && !parsedSource.success) {
      addIssue(issues, "citation_invalid", "warning");
      return;
    }
    const source = parsedSource.success ? parsedSource.data : undefined;
    const normalized: HarnessCitation = { ...(documentId === undefined ? {} : { documentId }), title, ...(url && !source ? { url } : {}), ...(source ? { source } : {}) };
    const identity = source ? sourceId(source) : documentId !== undefined ? `document:${documentId}` : `source:${title}\u0000${url ?? ""}`;
    const existing = identities.get(identity);
    if (existing !== undefined) {
      indexMap.set(originalIndex + 1, existing);
      addIssue(issues, "citation_deduplicated", "info");
      return;
    }
    output.push(normalized);
    identities.set(identity, output.length);
    indexMap.set(originalIndex + 1, output.length);
  });
  return { citations: output, indexMap };
}

function reconcileCitationReferences(answer: string, indexMap: Map<number, number>, issues: Map<HarnessIssueCode, HarnessIssue>): string {
  return answer.replace(/\[(\d{1,3})\]/g, (whole, rawIndex: string) => {
    const mapped = indexMap.get(Number(rawIndex));
    if (mapped === undefined) {
      addIssue(issues, "citation_reference_missing", "warning");
      return "（来源未提供）";
    }
    return `[${mapped}]`;
  });
}

function truncateAtBoundary(answer: string, maxChars: number): string {
  const room = Math.max(40, maxChars);
  const prefix = answer.slice(0, room);
  const candidates = [prefix.lastIndexOf("。"), prefix.lastIndexOf("！"), prefix.lastIndexOf("？"), prefix.lastIndexOf("\n")];
  const boundary = Math.max(...candidates);
  return (boundary >= Math.floor(room * 0.55) ? prefix.slice(0, boundary + 1) : prefix.trimEnd()).trimEnd();
}

export function buildResearchEvidenceAnswer(items: { title: string; snippet: string; year?: number }[]): string {
  const lines = items.slice(0, 6).map((item, index) => {
    const title = item.title.replace(/[<>\[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 180) || `来源 ${index + 1}`;
    const snippet = item.snippet.replace(/[<>\[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 360);
    const year = item.year ? `（${item.year}）` : "";
    return `${index + 1}. **${title}**${year} [${index + 1}]${snippet ? `\n   - 摘要证据：${snippet}` : ""}`;
  });
  return `### 基于一手来源的调研结果\n\n下面只整理本轮实际检索到的论文或官方资料摘要，不用模型记忆补写时间线。\n\n${lines.join("\n")}\n\n### 证据边界\n\n这些摘要能够确认资料与原始主题直接相关；摘要没有明确说明的年代划分、机构归属、方法细节和实验结论不作推断。如需继续深入，可以指定其中一篇论文，我会在取得全文后逐节梳理。`;
}

export function validateHarnessOutput(input: ValidateOutputInput): HarnessOutputResult {
  const issues = new Map<HarnessIssueCode, HarnessIssue>();
  const originalChars = typeof input.answer === "string" ? input.answer.length : 0;
  let answer = sanitizeMarkdown(typeof input.answer === "string" ? input.answer : "", issues);
  if (input.suppressSearchOperationalNoise) {
    answer = removeSearchOperationalNoise(answer, issues);
  }
  if (input.requireFreshEvidence) {
    const currentYear = input.currentYear ?? new Date().getFullYear();
    answer = answer.replace(/\b(20\d{2}|21\d{2}|22\d{2})\s*年/g, (whole, rawYear: string) => {
      const year = Number(rawYear);
      if (year <= currentYear + 10) return whole;
      addIssue(issues, "implausible_future_year", "critical");
      return "年份异常（待核验）";
    });
    if ((input.freshEvidenceCount ?? 0) < 1) {
      addIssue(issues, "fresh_evidence_missing", "critical");
      answer = input.correctionRequested
        ? "你提出质疑是合理的：上一轮结论没有可核验的最新一手来源，我应当撤回，而不是继续坚持。当前仍未取得权威来源，因此我不能可靠地给出具体型号、排名或发布日期；请以厂商官网的模型列表和发布公告为准。"
        : "这是一个会随时间变化的问题，但本次未取得可核验的最新一手来源，因此我不能可靠地给出具体型号、排名、发布日期或性能结论。请稍后重试联网检索，或以厂商官网的模型列表和发布公告为准。";
    }
  }
  if (input.requireResearchEvidence && (input.researchEvidenceCount ?? 0) < 1) {
    addIssue(issues, "research_evidence_missing", "critical");
    answer = "这是一个需要查阅论文或官方技术资料的研究型问题，但本次没有取得与原始主题直接相关、可核验的一手来源，因此我暂时不能给出可靠的技术演进结论。请稍后重试联网调研；我不会用其他领域的同名内容或未经核验的记忆拼接答案。";
  }
  if (input.requireResearchEvidence && (input.researchEvidenceCount ?? 0) > 0) {
    const allowedYears = new Set(input.researchEvidenceYears ?? []);
    answer = answer.replace(/\b20\d{2}\s*年/g, (whole) => {
      const year = Number(whole.match(/20\d{2}/)?.[0]);
      if (allowedYears.has(year)) return whole;
      addIssue(issues, "research_year_unsupported", "critical");
      return "具体年份待来源核验";
    });
    const evidence = (input.researchEvidenceText ?? "").replace(/\s+/g, " ").toLowerCase();
    answer = answer.replace(/[\u4e00-\u9fffA-Za-z·]{2,16}(?:大学|研究院|实验室|公司)/g, (entity) => {
      if (evidence.includes(entity.toLowerCase())) return entity;
      addIssue(issues, "research_entity_unsupported", "critical");
      return "论文作者机构";
    });
    if ((issues.has("research_year_unsupported") || issues.has("research_entity_unsupported")) && input.researchEvidenceItems?.length) {
      answer = buildResearchEvidenceAnswer(input.researchEvidenceItems);
    }
  }
  if (input.correctionRequested && (input.freshEvidenceCount ?? 0) > 0) {
    const hasReviewVerdict = /(?:经(?:过)?(?:复查|核验|核对)|上一轮|此前回答|先前回答|你指出得对|确实有误|并没有错|无法确认)/.test(answer);
    if (!hasReviewVerdict) {
      addIssue(issues, "correction_not_addressed", "critical");
      answer = "本次没有形成足够明确、可追溯的复查结论，因此我不能继续沿用上一轮回答。请以本轮列出的可靠来源为准；我会在重新核验后明确说明原回答哪里正确、哪里有误。";
    }
  }
  answer = removeDuplicateBlocks(removeInlineRepetition(answer, issues), issues).trim();
  const citationResult = validateCitations(Array.isArray(input.citations) ? input.citations : [], input.allowedCitationUrls, issues);
  answer = reconcileCitationReferences(answer, citationResult.indexMap, issues);

  let action: HarnessOutputResult["action"] = (
    (input.requireFreshEvidence && (input.freshEvidenceCount ?? 0) < 1)
    || (input.requireResearchEvidence && (input.researchEvidenceCount ?? 0) < 1)
    || (input.correctionRequested && issues.has("correction_not_addressed"))
  ) ? "replace" : "pass";
  let truncation: HarnessOutputResult["truncation"] = "none";
  if (!answer.replace(/[\s\u200B-\u200D\uFEFF]/g, "")) {
    addIssue(issues, "empty_answer", "critical");
    answer = EMPTY_FALLBACK;
    action = "replace";
  }
  const maxChars = Math.max(40, Math.min(input.maxChars ?? DEFAULT_MAX_CHARS, 100_000));
  if (answer.length > maxChars) {
    answer = `${truncateAtBoundary(answer, maxChars)}\n\n（回答较长，已安全截断。可以指定其中一部分继续追问。）`;
    truncation = "harness_limit";
    addIssue(issues, "answer_truncated", "warning");
  } else if (input.finishReason === "length") {
    answer = `${answer}\n\n（回答达到模型输出上限，可能尚未完整。可以继续追问需要展开的部分。）`;
    truncation = "model_limit";
    addIssue(issues, "model_length_limit", "warning");
  }
  if (action !== "replace" && issues.size) action = "sanitize";
  const issueList = [...issues.values()];
  return {
    answer, citations: citationResult.citations, action, truncation,
    issues: issueList,
    validationCode: issueList.length ? issueList.map((issue) => `${issue.code}:${issue.count}`).join(",") : "ok",
    metrics: {
      originalChars, finalChars: answer.length,
      inputCitations: input.citations.length, outputCitations: citationResult.citations.length,
      issueCount: issueList.length
    }
  };
}

export interface HarnessToolResult { tool: string; label: string; lines: string[]; citations: HarnessCitation[] }

/** 工具输出运行时边界：非法形状丢弃，单工具最多 50 行/12000 字，URL 与终稿同一策略。 */
export function validateHarnessToolResult(value: unknown): { result: HarnessToolResult | null; validationCode: string } {
  if (!value || typeof value !== "object") return { result: null, validationCode: "tool_shape_invalid" };
  const raw = value as Partial<HarnessToolResult>;
  if (typeof raw.tool !== "string" || !raw.tool.trim() || typeof raw.label !== "string" || !Array.isArray(raw.lines) || !Array.isArray(raw.citations)) {
    return { result: null, validationCode: "tool_shape_invalid" };
  }
  let remaining = 12_000;
  const lines: string[] = [];
  for (const item of raw.lines.slice(0, 50)) {
    if (typeof item !== "string" || remaining <= 0) continue;
    // 工具数据会被放进 XML 分隔块；中和尖括号，避免数据伪造 </平台数据> 闭合标签逃逸边界。
    const line = item.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replaceAll("<", "‹").replaceAll(">", "›").trim().slice(0, remaining);
    if (line) { lines.push(line); remaining -= line.length; }
  }
  const citationIssues = new Map<HarnessIssueCode, HarnessIssue>();
  const citations = validateCitations(raw.citations as HarnessCitation[], undefined, citationIssues).citations;
  const truncated = raw.lines.length > lines.length || remaining <= 0;
  return {
    result: {
      tool: raw.tool.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40),
      label: raw.label.replace(/[\r\n<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120),
      lines, citations
    },
    validationCode: [truncated ? "tool_output_truncated" : "ok", ...citationIssues.keys()].filter((item, index, all) => item !== "ok" || all.length === 1).join(",")
  };
}
