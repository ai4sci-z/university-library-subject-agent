export type ConsultationAttachment = {
  name: string;
  size: number;
  type?: string;
};

export type ConsultationMetadata = {
  consultationTopic?: string | null;
  consultationAttachments?: ConsultationAttachment[];
};

export type ConsultationMessage = ConsultationMetadata & {
  id: number;
  sessionId: string;
  role: string;
  content: string;
  createdAt: string | Date;
};

export type ConsultationSession = {
  sessionId: string;
  messages: ConsultationMessage[];
  topic: string | null;
  attachments: ConsultationAttachment[];
  latestAt: string | Date;
  status: "awaiting_reply" | "answered";
};

function formatBytes(value: number) {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${Math.ceil(value / 1_024)} KB`;
  return `${(value / 1_048_576).toFixed(1)} MB`;
}

export function consultationAttachmentSummary(items: ConsultationAttachment[] | undefined) {
  return (items ?? []).map((item) => `${item.name}（${formatBytes(item.size)}）`).join("、");
}

function timestamp(value: string | Date) {
  const result = new Date(value).getTime();
  return Number.isFinite(result) ? result : 0;
}

export function formatConsultationTime(value: string | Date) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function groupConsultationMessages(items: ConsultationMessage[]): ConsultationSession[] {
  const groups = new Map<string, ConsultationMessage[]>();
  for (const item of items) {
    groups.set(item.sessionId, [...(groups.get(item.sessionId) ?? []), item]);
  }
  return [...groups.entries()]
    .map(([sessionId, messages]) => {
      const ordered = [...messages].sort((a, b) => timestamp(a.createdAt) - timestamp(b.createdAt) || a.id - b.id);
      const firstWithMetadata = ordered.find((message) => message.consultationTopic || message.consultationAttachments?.length) ?? ordered[0];
      const latest = ordered[ordered.length - 1];
      return {
        sessionId,
        messages: ordered,
        topic: firstWithMetadata?.consultationTopic ?? null,
        attachments: firstWithMetadata?.consultationAttachments ?? [],
        latestAt: latest?.createdAt ?? new Date(0),
        status: latest?.role === "expert" ? "answered" as const : "awaiting_reply" as const
      };
    })
    .sort((a, b) => timestamp(b.latestAt) - timestamp(a.latestAt));
}
