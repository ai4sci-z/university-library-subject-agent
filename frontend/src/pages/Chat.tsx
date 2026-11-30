import { FormEvent, memo, useEffect, useRef, useState } from "react";
import { ListChecks, MessageSquarePlus } from "lucide-react";
import Markdown from "react-markdown";
import { Link, useNavigate } from "react-router";
import { api, API_URL, canUseApi } from "@/lib/api";
import { getStoredToken, logout } from "@/lib/auth";
import { subjects } from "@/lib/constants";
import { emitAuthChange, useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { useToast } from "@/hooks/useToast";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { SourceLinks } from "@/components/common/SourceLinks";
import { citationHref, type Citation } from "@/lib/citation-links";

// 六个功能按钮。选中表示「我大体在做这件事」，是偏好而非硬性模板：
// 后端每条提问仍会判断这次是否真的适用（寒暄、与该功能无关的提问会自动绕过）。
// 默认不选中任何一个；再点一次可取消选择。
const tools = [["▤", "综述辅助"], ["♧", "选题研判"], ["☷", "大纲梳理"], ["✎", "文稿润色"], ["▣", "格式校验"], ["⌕", "引注核查"]] as const;
const commonQuestionBatches = [
  ["如何快速确定论文选题？", "文献综述应该如何组织？", "怎样识别高质量学术文献？", "论文大纲需要包含哪些部分？", "如何规范参考文献格式？"],
  ["如何发现研究空白？", "定量研究怎样选择样本？", "怎样判断引文是否可靠？", "论文摘要如何压缩信息？", "如何检查引用与参考文献对应关系？"]
] as const;
const hotQuestions = ["生成式AI如何改变学术研究？", "数字人文有哪些常用研究方法？", "国家社科基金选题趋势", "如何评价期刊影响力？", "交叉学科研究如何设计？"];
type ToolName = (typeof tools)[number][1];
type Message = { role: "user" | "assistant"; content: string; citations?: Citation[] };
type PendingChat = { requestId: string; question: string; sessionId: string };

function ChatPrimaryActions({
  onOpenAgent,
  onNewConversation
}: {
  onOpenAgent: () => void;
  onNewConversation: () => void;
}) {
  return (
    <div className="chat-primary-actions" aria-label="对话主要操作">
      <button className="outline-btn side-new-chat" type="button" onClick={onOpenAgent}>
        <ListChecks aria-hidden="true" />
        <span>多步骤智能任务</span>
      </button>
      <button className="outline-btn side-new-chat primary" type="button" onClick={onNewConversation}>
        <MessageSquarePlus aria-hidden="true" />
        <span>开启新对话</span>
      </button>
    </div>
  );
}

class ChatStreamRetryError extends Error {
  constructor(
    message: string,
    readonly category = "network",
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "ChatStreamRetryError";
  }
}

function createSessionId() {
  return `chat-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function createRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// 对话在本次登录会话内持久保存：切到其他页面再回来内容仍在，不会白问一遍。
// 退出登录（sessionStorage 随会话清除 + 换账号显式清空）后自然开始新对话。
const CHAT_STATE_KEY = "library-subject-agent-chat";
type PersistedChat = {
  userId: string;
  sessionId: string;
  messages: Message[];
  selectedTool: ToolName | "";
  modelId?: string;
  mode: "通用版" | "学科专业版";
  subject: string;
  pending?: PendingChat | null;
};

// ===== 跨挂载的流式直播桥 =====
// 问题：SSE 流是在某一次 Chat 挂载里发起的。用户切去别的页面再回来，
// 是一个**新的组件实例**——旧流虽然还在跑、也在落盘，但它 setState 的对象是
// 已卸载的旧实例，新实例只拿到挂载瞬间的快照，画面看起来就是「模型停了」。
// 解法：把「正在直播的消息」放到模块作用域，任何一次挂载都来这里订阅。
// 旧流每次提交都向桥广播；新实例挂载时先取桥上的最新内容，再持续接收后续帧。
const liveStream = {
  active: false,
  ownerUserId: null as string | null,
  sessionId: null as string | null,
  requestId: null as string | null,
  messages: null as Message[] | null,
  abort: null as AbortController | null,
  listeners: new Set<(messages: Message[], active: boolean) => void>(),
  publish(messages: Message[], active: boolean) {
    this.messages = messages;
    this.active = active;
    for (const listener of this.listeners) listener(messages, active);
  },
  reset() {
    this.abort?.abort();
    this.active = false;
    this.ownerUserId = null;
    this.sessionId = null;
    this.requestId = null;
    this.messages = null;
    this.abort = null;
  }
};

function loadPersistedChat(userId: string | undefined): PersistedChat | null {
  if (!userId) return null;
  try {
    const raw = window.sessionStorage.getItem(CHAT_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedChat;
    return parsed.userId === userId ? parsed : null;
  } catch {
    return null;
  }
}


// 单条消息独立成组件并做浅比较缓存：AI 逐字输出时只有最后一条会重新渲染，
// 已完成的历史消息不再随每个字块重建 DOM——这是输出过程中还能顺畅滚动的关键。
const ChatMessageRow = memo(function ChatMessageRow({ role, content, citations }: Message) {
  // 复制反馈只在本条消息内部，不打扰其他消息；两秒后自动复位
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);
  const copy = async () => {
    let succeeded = false;
    try {
      await navigator.clipboard.writeText(content);
      succeeded = true;
    } catch {
      // 非安全上下文（http）下 clipboard API 不可用，退回旧接口
      const area = document.createElement("textarea");
      area.value = content;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      succeeded = document.execCommand("copy");
      document.body.removeChild(area);
    }
    if (!succeeded) return;
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      setCopied(false);
      copiedTimer.current = null;
    }, 2000);
  };
  return (
    <div className={`chat-message ${role}`}>
      <b>{role === "user" ? "你" : "书"}</b>
      <div className="chat-body">
        {role === "assistant" && content ? (
          <button type="button" className="chat-copy" onClick={copy} aria-label="复制这段回答" title="复制这段回答">
            {copied ? "已复制" : "复制"}
          </button>
        ) : null}
        {role === "assistant" ? <Markdown components={{
          a: ({ href, children }) => {
            const allowed = citations?.some((citation) => citationHref(citation) === href);
            return allowed && href ? href.startsWith("/") ? <Link to={href}>{children}</Link>
              : <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
          }, img: () => null
        }}>{content}</Markdown> : <p>{content}</p>}
        {citations?.length ? <SourceLinks citations={citations} /> : null}
        {role === "assistant" && content ? <small>生成式回答需要人工核验，请对照来源确认。</small> : null}
      </div>
    </div>
  );
});

export function Chat() {
  const { user } = useAuth();
  const restored = useRef(loadPersistedChat(user?.id)).current;
  const [selectedTool, setSelectedTool] = useState<ToolName | "">(restored?.selectedTool ?? "");
  // 可选模型：全部跑在各家官方云端，本平台免费调用，不占用服务器算力
  const [models, setModels] = useState<{ id: string; label: string; hint: string; group: string; available: boolean }[]>([]);
  const [modelGroup, setModelGroup] = useState<string>("");
  const [modelId, setModelId] = useState<string>(restored?.modelId ?? "");
  const [modelOpen, setModelOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const closeModelMenu = () => { setModelOpen(false); setModelGroup(""); };
  // 副选项卡默认在主菜单右侧；右边空间不够时自动翻到左侧，避免被视口裁掉。
  // 用实测而不是写死断点：主菜单位置随输入栏宽度变化，断点猜不准。
  const [submenuFlipped, setSubmenuFlipped] = useState(false);
  useEffect(() => {
    if (!modelGroup) return;
    const frame = requestAnimationFrame(() => {
      const menu = pickerRef.current?.querySelector(".model-menu") as HTMLElement | null;
      const sub = pickerRef.current?.querySelector(".model-submenu") as HTMLElement | null;
      if (!menu || !sub) return;
      const rect = menu.getBoundingClientRect();
      setSubmenuFlipped(rect.right + sub.offsetWidth + 12 > window.innerWidth);
    });
    return () => cancelAnimationFrame(frame);
  }, [modelGroup]);
  // 点选项卡以外的任何地方、或按 Esc，都收起菜单——这是下拉菜单的通行预期
  useEffect(() => {
    if (!modelOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) closeModelMenu();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeModelMenu(); };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown, { passive: true });
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [modelOpen]);

  useEffect(() => {
    if (!canUseApi()) return;
    api.chat.models.query()
      .then((data) => {
        setModels([...data.models, ...data.plannedModels]);
        setModelId((current) => data.models.some((item) => item.id === current)
          ? current
          : data.defaultModelId ?? "");
      })
      .catch(() => { /* 取不到就不显示选择器，不影响提问 */ });
  }, []);
  const [mode, setMode] = useState<"通用版" | "学科专业版">(restored?.mode ?? "通用版");
  const [subject, setSubject] = useState<(typeof subjects)[number]>((restored?.subject as (typeof subjects)[number]) ?? subjects[0]);
  const [question, setQuestion] = useState("");
  const [messages, setMessages] = useState<Message[]>(restored?.messages ?? []);
  // 消息的「真源」放在 ref 里，而不是只靠 React state。
  //
  // 原因：用户在第一条回答还没生成完时切到别的导航页，Chat 组件被卸载，
  // 但 SSE 流还在继续读。此时流里的 setMessages 打在一个已卸载的组件上，
  // 什么也不会发生——于是这段回答既没进界面、也没进 sessionStorage，
  // 用户切回来看到的是空的，等于「切个页面回答就没了」。
  // 把内容同时写进 ref 并直接落盘，就与组件挂载与否解耦了。
  const messagesRef = useRef<Message[]>(restored?.messages ?? []);
  const [questionBatch, setQuestionBatch] = useState(0);
  const [webSearch, setWebSearch] = useState(false);
  const [sessionId, setSessionId] = useState(() => restored?.sessionId ?? createSessionId());
  const sessionRef = useRef(sessionId);
  const [pendingNewChat, setPendingNewChat] = useState(false);
  const { showToast, toastNode } = useToast();
  const navigate = useNavigate();
  const requireAuth = useRequireAuth(Boolean(user));
  const fileRef = useRef<HTMLInputElement>(null);
  function readFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    file.text().then((text) => {
      setQuestion(text.slice(0, 4000));
      showToast("文稿内容已填入输入框，可直接润色或校验");
    });
    event.target.value = "";
  }
  const [streaming, setStreaming] = useState(liveStream.active);
  const [streamStage, setStreamStage] = useState("正在准备回答…");
  const pendingRef = useRef<PendingChat | null>(restored?.pending ?? null);
  const askInFlightRef = useRef(false);
  const [recoveryPending, setRecoveryPending] = useState(Boolean(restored?.pending));
  useEffect(() => {
    if (!user?.id || !canUseApi() || pendingRef.current || liveStream.active) return;
    let cancelled = false;
    const startingSession = sessionRef.current;
    const startingMessages = messagesRef.current;
    const savedSession = restored?.userId === user.id ? restored.sessionId : undefined;
    void api.chat.history.query(savedSession ? { sessionId: savedSession } : undefined).then((data) => {
      if (cancelled || askInFlightRef.current || liveStream.active || sessionRef.current !== startingSession || messagesRef.current !== startingMessages) return;
      const items = data.items.filter((item) => !item.sessionId.startsWith("expert-"));
      const targetSession = savedSession ?? items.at(-1)?.sessionId;
      if (!targetSession) return;
      const history: Message[] = items.filter((item) => item.sessionId === targetSession && item.deliveryStatus === "completed")
        .map((item) => ({ role: item.role as Message["role"], content: item.content, citations: item.citations }));
      sessionRef.current = targetSession;
      saveCtx.current = { ...saveCtx.current, sessionId: targetSession };
      setSessionId(targetSession);
      commitMessages(history);
    }).catch(() => { /* Keep the current session; a source click still requires server authorization. */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);
  // 挂载即接上直播：如果有一条流正在跑（用户切走又切回来），
  // 立刻采用桥上最新内容，并订阅后续每一帧
  useEffect(() => {
    // 模块级直播桥必须绑定账号。A 退出、B 在同一标签页登录时，绝不能让 B
    // 接到 A 尚未完成的回答或把它写进 B 的本地会话。
    if (liveStream.ownerUserId && liveStream.ownerUserId !== user?.id) liveStream.reset();
    const listener = (list: Message[], active: boolean) => {
      if (liveStream.ownerUserId !== user?.id || liveStream.sessionId !== sessionRef.current) return;
      messagesRef.current = list;
      setMessages(list);
      setStreaming(active);
    };
    liveStream.listeners.add(listener);
    if (liveStream.active && liveStream.messages && liveStream.ownerUserId === user?.id) listener(liveStream.messages, true);
    return () => { liveStream.listeners.delete(listener); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);
  const streamAbort = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 是否跟随最新内容。默认跟随；用户一旦主动向上翻看历史立刻停止跟随，
  // 翻回底部后自动恢复。滚轮/触摸/按键都算主动操作——它们要立即生效，
  // 不能等浏览器异步派发的 scroll 事件，否则下一段输出会抢先把视图拽回底部。
  const followBottom = useRef(true);
  const selfScrollTop = useRef(-1);
  const stopFollowing = () => { followBottom.current = false; };
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => { if (event.deltaY < 0) stopFollowing(); };
    const onTouch = () => stopFollowing();
    const onKey = (event: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event.key)) stopFollowing();
    };
    // scroll 只负责「用户滑回底部后恢复跟随」；程序自身写入的滚动位置要排除掉
    const onScroll = () => {
      if (Math.abs(node.scrollTop - selfScrollTop.current) < 2) return;
      followBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
    };
    node.addEventListener("wheel", onWheel, { passive: true });
    node.addEventListener("touchmove", onTouch, { passive: true });
    node.addEventListener("keydown", onKey);
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("touchmove", onTouch);
      node.removeEventListener("keydown", onKey);
      node.removeEventListener("scroll", onScroll);
    };
  }, [messages.length > 0]);
  // 内容变化（含流式逐字输出）时贴到底部；Markdown 渲染完成后高度还会再变，
  // 因此下一帧再校正一次，避免长回答只滚了一半。
  useEffect(() => {
    const stick = () => {
      const node = scrollRef.current;
      if (!node || !followBottom.current) return;
      node.scrollTop = node.scrollHeight;
      selfScrollTop.current = node.scrollTop;
    };
    stick();
    const raf = requestAnimationFrame(stick);
    return () => cancelAnimationFrame(raf);
  }, [messages, streaming]);

  // 流式问答：同一 requestId 在服务端幂等。连接中断、刷新或 clean EOF 都用
  // 原请求号自动重连；只有收到显式 done 才算完成。
  async function askStream(content: string, requestId = createRequestId()) {
    if (askInFlightRef.current) return;
    askInFlightRef.current = true;
    const askSession = sessionRef.current;
    setStreaming(true);
    setRecoveryPending(false);
    setStreamStage("正在准备回答…");
    liveStream.active = true;
    liveStream.ownerUserId = user?.id ?? null;
    liveStream.sessionId = askSession;
    liveStream.requestId = requestId;
    pendingRef.current = { requestId, question: content, sessionId: askSession };
    saveChat(messagesRef.current);
    let bubbleAdded = messagesRef.current.at(-1)?.role === "assistant";
    const ensureBubble = () => {
      if (bubbleAdded) return;
      bubbleAdded = true;
      commitMessages([...messagesRef.current, { role: "assistant", content: "" }], false);
    };
    // 模型每几十毫秒吐一个字块。若每块都写一次 state，长回答会把整篇 Markdown
    // 反复重新解析、整列表重新协调，用户在输出期间就滑不动对话框。
    //
    // 上一版把提交固定合并到每 100 毫秒一次（每秒 10 次），滑得动了，但字是一顿一顿蹦出来的，
    // 不跟手。现在改用 requestAnimationFrame 驱动：**与屏幕刷新对齐，每帧最多提交一次**。
    // 60Hz 屏就是每秒 60 次、ProMotion 屏更高，肉眼是连续流出而不是跳字；
    // 同时「每帧至多一次」这个上限天然存在，不会像完全不节流那样一帧内重复渲染把滚动卡死。
    // 另外浏览器在标签页切到后台时会自动停发 rAF，不空转耗电。
    let answer = bubbleAdded ? messagesRef.current.at(-1)?.content ?? "" : "";
    // 刷新恢复或点“继续未完成回答”时，气泡里已经有上一条连接留下的草稿。
    // 新连接的第一个正文块必须替换草稿，不能从后面拼接造成重复段落。
    let replaceOnNextPayload = bubbleAdded;
    let raf: number | null = null;
    let lastSavedAt = 0;
    const commit = () => {
      raf = null;
      const items = messagesRef.current;
      if (items.length === 0) return;
      const next = [...items];
      next[next.length - 1] = { role: "assistant", content: answer };
      // 落盘限流到每秒一次：逐帧序列化整段对话太贵，会把省下来的帧又吃回去。
      // 流结束时无条件再存一次（见下方 finally），所以不会丢尾巴。
      const now = performance.now();
      const persist = now - lastSavedAt > 1000;
      if (persist) lastSavedAt = now;
      commitMessages(next, persist);
    };
    const flush = () => {
      if (raf === null) raf = requestAnimationFrame(commit);
    };
    const cancelPending = () => { if (raf !== null) { cancelAnimationFrame(raf); raf = null; } };
    const retryDelays = (window as typeof window & { __CHAT_STREAM_RETRY_DELAYS__?: number[] }).__CHAT_STREAM_RETRY_DELAYS__
      ?? [500, 1_200, 2_500, 5_000, 8_000];
    try {
      for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
        const controller = new AbortController();
        streamAbort.current = controller;
        liveStream.abort = controller;
        const token = getStoredToken();
        let doneSeen = false;
        let payloadSeen = false;
        if (attempt > 0) setStreamStage(`连接中断，正在自动续传（第 ${attempt + 1} 次）…`);
        try {
        const response = await fetch(`${API_URL.replace(/\/trpc\/?$/, "")}/api/chat/stream`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { "x-local-auth-token": token, authorization: `Bearer ${token}` } : {})
        },
        credentials: "include",
        signal: controller.signal,
        body: JSON.stringify({
          question: content,
          sessionId: askSession,
          subject: mode === "学科专业版" ? subject : undefined,
          mode: mode === "学科专业版" ? "subject" : "general",
          feature: selectedTool || undefined,
          modelId: modelId || undefined,
          webSearch,
          requestId
        })
      });

      if (!response.ok || !response.body) {
        const payload = await response.json().catch(() => ({ message: "回答生成失败，请稍后重试。" })) as {
          message?: string; retryable?: boolean; category?: string; retryAfterMs?: number;
        };
        if (response.status === 401) {
          const kicked = payload.message?.includes("其他设备登录") ?? false;
          // 令牌失效后必须同步清除顶部登录外观，不能留下“已登录但问答要求登录”的矛盾状态。
          logout();
          emitAuthChange();
          showToast(kicked ? "账号已在其他设备登录，本设备已自动退出，请重新登录。" : "登录状态已失效，请重新登录。");
          window.setTimeout(() => navigate(kicked ? "/login?reason=kicked" : "/login"), 600);
          return;
        }
        const retryable = payload.retryable ?? ([408, 425, 429, 502, 503, 504].includes(response.status)
          && !(payload.message?.includes("正在接入中") ?? false));
        if (retryable) throw new ChatStreamRetryError(
          payload.message ?? "连接暂时不可用，正在自动恢复。",
          payload.category ?? `http_${response.status}`,
          payload.retryAfterMs
        );
        ensureBubble();
        {
          const next = [...messagesRef.current];
          next[next.length - 1] = { role: "assistant", content: payload.message ?? "回答生成失败，请稍后重试。" };
          pendingRef.current = null;
          commitMessages(next);
        }
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let citations: Citation[] = [];
      let recoverableFailure: ChatStreamRetryError | null = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const eventLine = block.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
          const dataLine = block.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
          if (!dataLine) continue;
          // 服务端异常时 data 可能是半截 JSON（连接中断的最后一块）：
          // 解析失败跳过这一块即可，绝不能让整个流式回调抛异常终止渲染
          let parsedData: { text?: string; citations?: Citation[]; message?: string; stage?: string; retryable?: boolean; category?: string; retryAfterMs?: number };
          try {
            parsedData = JSON.parse(dataLine) as typeof parsedData;
          } catch {
            continue;
          }
          if (eventLine === "status" && parsedData.stage) {
            setStreamStage(parsedData.stage);
          } else if (eventLine === "delta" && parsedData.text) {
            // 恢复时服务端可能从头重算；首个新内容块先替换旧 partial，不能直接拼接造成重复。
            if ((attempt > 0 || replaceOnNextPayload) && !payloadSeen) answer = "";
            replaceOnNextPayload = false;
            payloadSeen = true;
            answer += parsedData.text;
            if (sessionRef.current !== askSession) return;
            ensureBubble();
            flush();          // 一帧最多提交一次，避免每个字都触发整篇重排
          } else if (eventLine === "replace" && parsedData.text) {
            // 服务端 Harness 的权威终稿：覆盖流式草稿，确保 UI、落库和引用对应同一份已校验内容。
            answer = parsedData.text;
            replaceOnNextPayload = false;
            payloadSeen = true;
            if (sessionRef.current !== askSession) return;
            ensureBubble();
            flush();
          } else if (eventLine === "done") {
            doneSeen = true;
            citations = parsedData.citations ?? [];
          } else if (eventLine === "error" && parsedData.message) {
            if (parsedData.retryable === false) {
              answer = parsedData.message;
              replaceOnNextPayload = false;
            } else {
              recoverableFailure = new ChatStreamRetryError(
                parsedData.message,
                parsedData.category ?? "network",
                parsedData.retryAfterMs
              );
              answer = answer || parsedData.message;
            }
          }
        }
      }
      if (!doneSeen) throw recoverableFailure ?? new ChatStreamRetryError("连接提前结束，正在自动恢复。", "network");
      cancelPending();
      if (sessionRef.current !== askSession) return;
      ensureBubble();
      {
        const next = [...messagesRef.current];
        next[next.length - 1] = { role: "assistant", content: answer, citations };
        pendingRef.current = null;
        commitMessages(next);      // 无条件落盘，不受限流影响
      }
      setRecoveryPending(false);
      return;
      } catch (error) {
        if ((error as Error)?.name === "AbortError" || sessionRef.current !== askSession) return;
        const retryError = error instanceof ChatStreamRetryError ? error : null;
        ensureBubble();
        const next = [...messagesRef.current];
        next[next.length - 1] = {
          role: "assistant",
          content: answer || retryError?.message || "连接暂时中断，正在保留任务并自动恢复…"
        };
        commitMessages(next);
        if (attempt === retryDelays.length - 1) {
          if (answer) {
            const terminal = [...messagesRef.current];
            terminal[terminal.length - 1] = {
              role: "assistant",
              content: `${answer}\n\n（连接中断，以上内容尚未完成。可继续恢复原回答。）`
            };
            commitMessages(terminal);
          }
          setRecoveryPending(true);
          setStreamStage("连接暂时不可用，可稍后继续未完成回答");
          return;
        }
        setStreamStage(retryError?.category === "rate_limit"
          ? "回答服务繁忙，正在按限流要求等待后续传…"
          : "连接暂时中断，正在保留任务并自动恢复…");
        replaceOnNextPayload = true;
        const delay = Math.min(8_000, Math.max(retryDelays[attempt], retryError?.retryAfterMs ?? 0));
        await new Promise((resolve) => window.setTimeout(resolve, delay));
      }
      }
    } finally {
      cancelPending();
      setStreaming(false);
      setStreamStage("正在准备回答…");
      liveStream.active = false;
      liveStream.abort = null;
      // 最后一帧广播「已结束」，让当前挂着的实例把输入框解锁
      liveStream.publish(messagesRef.current, false);
      streamAbort.current = null;
      askInFlightRef.current = false;
    }
  }

  // 落盘。刻意做成普通函数而不是只在 useEffect 里写：
  // 流式过程中即使组件已经卸载（用户切到别的页面），也要能把内容存下来。
  // 用 ref 持有最新的会话配置，这样 saveChat 不依赖闭包里的旧值。
  const saveCtx = useRef({ userId: user?.id, sessionId, selectedTool, mode, subject, modelId });
  saveCtx.current = { userId: user?.id, sessionId, selectedTool, mode, subject, modelId };
  const saveChat = (list: Message[]) => {
    const ctx = saveCtx.current;
    if (!ctx.userId) return;
    try {
      window.sessionStorage.setItem(CHAT_STATE_KEY, JSON.stringify({
        userId: ctx.userId, sessionId: ctx.sessionId, messages: list,
        selectedTool: ctx.selectedTool, mode: ctx.mode, subject: ctx.subject, modelId: ctx.modelId,
        pending: pendingRef.current
      } satisfies PersistedChat));
    } catch {
      // 存储受限时不影响使用，仅失去跨页面保留能力
    }
  };

  /**
   * 更新消息列表的唯一入口。
   * 三件事一起做：写 ref（真源）→ 落盘（与组件生命周期解耦）→ 更新界面。
   * 顺序不能反：先落盘再 setState，这样即使这一刻组件正在卸载，内容也已经存住了。
   */
  const commitMessages = (next: Message[], persist = true) => {
    messagesRef.current = next;
    if (persist) saveChat(next);
    setMessages(next);
    // 广播给「当前挂载的实例」——可能就是自己（无害），也可能是切页回来的新实例
    liveStream.publish(next, liveStream.active);
  };

  // 刷新后自动接回未完成请求；网络恢复事件也会再次尝试。askInFlightRef 保证
  // React StrictMode、online 连发或多次挂载都不会并发创建第二条模型调用。
  useEffect(() => {
    const resume = () => {
      const pending = pendingRef.current;
      if (!user?.id || !pending || pending.sessionId !== sessionRef.current || askInFlightRef.current) return;
      void askStream(pending.question, pending.requestId);
    };
    resume();
    window.addEventListener("online", resume);
    return () => window.removeEventListener("online", resume);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  // 配置项（功能/模式/学科/模型）变化时也要落一次盘
  useEffect(() => {
    if (!user?.id) return;
    saveChat(messagesRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, sessionId, selectedTool, mode, subject, modelId]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const content = question.trim();
    if (!content || streaming) return;
    if (canUseApi() && !user) {
      showToast("登录后才能使用智能问答，请先登录");
      window.setTimeout(() => requireAuth({ returnTo: "/chat" }), 1200);
      return;
    }
    followBottom.current = true;   // 发新问题时回到跟随最新内容
    commitMessages([...messagesRef.current, { role: "user", content }]);
    setQuestion("");
    if (canUseApi()) void askStream(content);
    else commitMessages([...messagesRef.current, { role: "assistant", content: `离线演示：已收到“${content}”。正式环境将使用${selectedTool}能力生成回答。` }]);
  }

  function newConversation() {
    streamAbort.current?.abort();
    liveStream.abort?.abort();       // 旧实例发起的流也一并停掉
    liveStream.reset();
    pendingRef.current = null;
    setRecoveryPending(false);
    try { window.sessionStorage.removeItem(CHAT_STATE_KEY); } catch { /* 忽略存储受限 */ }
    const next = createSessionId();
    sessionRef.current = next;
    setSessionId(next);
    commitMessages([], false);
    setQuestion("");
  }

  function openAgentWorkbench() {
    if (requireAuth({ returnTo: "/agent" })) navigate("/agent");
  }

  function requestNewConversation() {
    if (!requireAuth({ returnTo: "/chat" })) return;
    if (messages.length) setPendingNewChat(true);
    else newConversation();
  }

  // 切换功能/模式/学科：只改变「下一条提问」使用的宏提示词，当前对话完整保留。
  // 正在生成的回答不受影响——它使用的是发起时快照的功能与学科。
  function switchTool(label: ToolName) {
    // 再点一次取消选择，回到「不指定功能」
    if (label === selectedTool) {
      setSelectedTool("");
      if (messages.length) showToast("已取消功能选择");
      return;
    }
    setSelectedTool(label);
    if (messages.length) {
      showToast(`已切换到「${label}」，将对下一条提问生效`);
    }
  }
  function switchMode(next: "通用版" | "学科专业版") {
    if (next === mode) return;
    setMode(next);
    if (messages.length) showToast(`已切换到${next}，将对下一条提问生效`);
  }
  function switchSubject(next: (typeof subjects)[number]) {
    if (next === subject) return;
    setSubject(next);
    if (messages.length) showToast(`学科已切换为${next}，将对下一条提问生效`);
  }

  const commonQuestions = commonQuestionBatches[questionBatch];
  return <main>
    {messages.length ? null : <section className="chat-banner"><div className="container"><h1>你好，我是学科智能体小书</h1><p>支持综述辅助、选题研判、大纲梳理、文稿润色、格式校验与引注核查</p></div></section>}
    <section className={`container chat-page ${messages.length ? "chatting" : ""}`}>
      {messages.length ? null : <div className="assistant-tip"><span>✦</span><p>你好！我可以基于图书馆学科资源协助你的研究。请选择功能，或直接输入问题。</p><ChatPrimaryActions onOpenAgent={openAgentWorkbench} onNewConversation={requestNewConversation} /></div>}
      <div className="chat-side">
      {messages.length ? <ChatPrimaryActions onOpenAgent={openAgentWorkbench} onNewConversation={requestNewConversation} /> : null}
      <div className="tool-grid" aria-label="写作工具">{tools.map(([icon, label]) => <button type="button" key={label} onClick={() => switchTool(label)} className={`tool-card ${selectedTool === label ? "selected" : ""}`} aria-pressed={selectedTool === label}><i>{icon}</i><b>{label}</b></button>)}</div>
      <div className="mode-tabs" aria-label="回答模式">{(["通用版", "学科专业版"] as const).map((item) => <button type="button" key={item} onClick={() => switchMode(item)} className={mode === item ? "active" : ""} aria-pressed={mode === item}>{item}</button>)}{mode === "学科专业版" ? <label className="subject-mode-select"><span>学科</span><select aria-label="专业学科" value={subject} onChange={(event) => switchSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label> : null}</div>
      </div>

      {messages.length ? <div className="qa-panel conversation-panel"><div className="panel-head"><h3>{selectedTool || "智能问答"} · {mode}{mode === "学科专业版" ? ` · ${subject}` : ""}</h3></div><div className="chat-scroll" ref={scrollRef}>{messages.map((item, index) => <ChatMessageRow key={`${item.role}-${index}`} role={item.role} content={item.content} citations={item.citations} />)}{streaming && messages[messages.length - 1]?.role === "user" ? <div className="chat-message assistant"><b>书</b><p className="thinking">{streamStage}</p></div> : null}</div></div> : <div className="qa-columns"><div className="qa-panel"><div className="panel-head"><h3>常见问题</h3><button type="button" onClick={() => setQuestionBatch((value) => (value + 1) % commonQuestionBatches.length)}>换一批 ↻</button></div>{commonQuestions.map((item) => <button key={item} onClick={() => setQuestion(item)} className="question-item">{item}<span>＋</span></button>)}</div><div className="qa-panel hot"><div className="panel-head"><h3>热门问题</h3></div>{hotQuestions.map((item, index) => <button key={item} onClick={() => setQuestion(item)} className="question-item"><i>{index + 1}</i>{item}<span>›</span></button>)}</div></div>}
      {recoveryPending && pendingRef.current && !streaming ? <div className="chat-recovery-panel" role="status" aria-label="回答恢复状态"><p>{streamStage}</p><button className="outline-btn chat-recovery" type="button" onClick={() => { const pending = pendingRef.current; if (pending) void askStream(pending.question, pending.requestId); }}>继续未完成回答</button></div> : null}
      <form className="chat-input" onSubmit={submit}>
        <input ref={fileRef} type="file" accept=".txt,.md" hidden onChange={readFile} />
        <button type="button" aria-label="上传文稿（txt/md）" title="上传文稿（txt/md），内容会填入输入框" onClick={() => fileRef.current?.click()}>＋</button>
        <input value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="请输入你的学术问题…"/>
        <label><input type="checkbox" checked={webSearch} onChange={(event) => setWebSearch(event.target.checked)}/> 联网搜索</label>
        {models.length > 0 ? (
          <div className={`model-picker ${modelOpen ? "open" : ""}`} ref={pickerRef}>
            <button
              type="button"
              className="model-trigger"
              onClick={() => {
                const next = !modelOpen;
                setModelOpen(next);
                setModelGroup(next ? (models.find((item) => item.id === modelId)?.group ?? "") : "");
              }}
              title="切换回答所用的模型"
            >
              {models.find((item) => item.id === modelId)?.label ?? "模型"}<i>⌄</i>
            </button>
            {modelOpen ? (
              <div className="model-menu" role="menu">
                {[...new Set(models.map((item) => item.group))].map((group) => (
                  <div key={group} className={`model-family ${group === modelGroup ? "open" : ""}${submenuFlipped ? " flip" : ""}`}>
                    <button
                      type="button"
                      role="menuitem"
                      aria-haspopup="true"
                      aria-expanded={group === modelGroup}
                      onClick={() => setModelGroup(group)}
                    >
                      <span>{group}</span>
                      <em>{models.filter((item) => item.group === group).some((item) => item.id === modelId) ? "●" : ""}</em>
                      <i>›</i>
                    </button>
                    {group === modelGroup ? (
                      <div className="model-submenu" role="menu">
                        {models.filter((item) => item.group === group).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            role="menuitem"
                            disabled={!item.available}
                            className={item.id === modelId ? "active" : ""}
                            onClick={() => {
                              if (!item.available) return;
                              setModelId(item.id);
                              closeModelMenu();
                              if (messages.length) showToast(`已切换到「${item.label}」，将对下一条提问生效`);
                            }}
                          >
                            <b>{item.label}{!item.available ? "（暂不可用）" : item.id === modelId ? " ✓" : ""}</b>
                            <small>{item.hint}</small>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <button className="send-btn" type="submit" disabled={streaming}>➤</button>
      </form>
    </section>
    <ConfirmDialog
      tone="subtle"
      open={pendingNewChat}
      title="开启新对话"
      description="当前对话将结束，历史记录仍保存在服务器。"
      confirmText="开启新对话"
      onConfirm={() => { setPendingNewChat(false); newConversation(); }}
      onCancel={() => setPendingNewChat(false)}
    />
    {toastNode}
  </main>;
}
