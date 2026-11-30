export type ConsultationMessage = {
  id: number;
  sessionId: string;
  role: string;
  content: string;
  citations?: unknown;
  createdAt: string | Date;
  userId: number | null;
  userName: string | null;
  consultationTopic?: string | null;
  consultationAttachments?: ConsultationAttachment[];
};

export type ConsultationAttachment = {
  name: string;
  size: number;
  type?: string;
};

const CONSULTATION_TOPICS = new Set([
  "研究方向指导",
  "论文写作建议",
  "课题申报咨询",
  "实验设计讨论",
  "学术合作洽谈"
]);

function consultationMetadata(value: unknown): { topic: string | null; attachments: ConsultationAttachment[] } {
  const first = Array.isArray(value) && value.length > 0 && typeof value[0] === "object" && value[0] !== null
    ? value[0] as Record<string, unknown>
    : null;
  const topic = typeof first?.topic === "string" && CONSULTATION_TOPICS.has(first.topic) ? first.topic : null;
  const attachments = Array.isArray(first?.attachments)
    ? first.attachments.flatMap((item): ConsultationAttachment[] => {
      if (typeof item !== "object" || item === null) return [];
      const candidate = item as Record<string, unknown>;
      if (typeof candidate.name !== "string" || !candidate.name.trim() || typeof candidate.size !== "number"
        || !Number.isSafeInteger(candidate.size) || candidate.size < 0) return [];
      return [{ name: candidate.name, size: candidate.size, ...(typeof candidate.type === "string" && candidate.type ? { type: candidate.type } : {}) }];
    })
    : [];
  return { topic, attachments };
}

export function decorateConsultationMessage<T extends { citations?: unknown }>(row: T): T & {
  consultationTopic: string | null;
  consultationAttachments: ConsultationAttachment[];
} {
  const metadata = consultationMetadata(row.citations);
  return { ...row, consultationTopic: metadata.topic, consultationAttachments: metadata.attachments };
}

export type ConsultationSession = {
  sessionId: string;
  userLabel: string;
  status: "awaiting_reply" | "answered";
  latestAt: string | Date;
  messages: ConsultationMessage[];
};

function timestamp(value: string | Date): number {
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function buildConsultationSessions(items: ConsultationMessage[]): ConsultationSession[] {
  const groups = new Map<string, ConsultationMessage[]>();
  for (const item of items) groups.set(item.sessionId, [...(groups.get(item.sessionId) ?? []), item]);

  return [...groups.entries()]
    .map(([sessionId, messages]) => {
      const ordered = [...messages].sort((a, b) => timestamp(a.createdAt) - timestamp(b.createdAt) || a.id - b.id);
      const asker = ordered.find((message) => message.role === "user");
      const latest = ordered[ordered.length - 1]!;
      const displayName = asker?.userName?.trim();
      return {
        sessionId,
        userLabel: displayName || (asker?.userId ? `用户 ${asker.userId}` : "游客"),
        // Only a real expert message closes the queue item. Unknown legacy roles remain visible as pending.
        status: latest.role === "expert" ? "answered" as const : "awaiting_reply" as const,
        latestAt: latest.createdAt,
        messages: ordered
      };
    })
    .sort((a, b) => Number(b.status === "awaiting_reply") - Number(a.status === "awaiting_reply")
      || timestamp(b.latestAt) - timestamp(a.latestAt));
}
