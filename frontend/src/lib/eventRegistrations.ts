import { useEffect, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";

export type RegistrationStatus = "pending" | "approved" | "rejected" | "cancelled";
type EventDate = string | Date | null | undefined;

export const registrationLabels: Record<RegistrationStatus, string> = {
  pending: "待审核", approved: "已通过", rejected: "未通过", cancelled: "已取消"
};

export function eventTimestamp(value: EventDate) {
  return value ? new Date(value).getTime() : NaN;
}

export function formatEventTime(value: EventDate) {
  const timestamp = eventTimestamp(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "待公布";
}

export function registrationCutoff(startsAt: EventDate, deadline: EventDate) {
  const times = [eventTimestamp(startsAt), eventTimestamp(deadline)].filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)) : undefined;
}

// Refresh at the next time boundary, including when a background tab regains focus.
export function useEventClock(...dates: EventDate[]) {
  const [now, setNow] = useState(Date.now);
  const nextBoundary = Math.min(...dates.map(eventTimestamp).filter((time) => time > now));
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const timer = Number.isFinite(nextBoundary)
      ? window.setTimeout(refresh, Math.min(Math.max(nextBoundary - Date.now(), 0) + 1, 2_147_483_647))
      : undefined;
    window.addEventListener("focus", refresh);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", refresh); };
  }, [nextBoundary, now]);
  return now;
}

export function invalidateRegistrationQueries(client: QueryClient) {
  return Promise.all([
    "event-registration", "event-detail", "events", "my-registrations", "my-profile", "my-stats",
    "admin-registrations", "admin-events", "admin-user-center", "admin-overview", "admin-summary", "admin-trends", "my-notifications"
  ].map((key) => client.invalidateQueries({ queryKey: [key] })));
}

export function downloadEventCalendar(payload: { filename: string; content: string; mimeType: string }) {
  if (payload.mimeType !== "text/calendar;charset=utf-8" || !payload.content.trimStart().startsWith("BEGIN:VCALENDAR")) {
    throw new Error("日历文件无效，请稍后重试。");
  }
  const filename = payload.filename.replace(/[\u0000-\u001f\u007f/\\:*?"<>|\u202a-\u202e\u2066-\u2069]/g, "_").replace(/^\.+/, "").slice(0, 180);
  const url = URL.createObjectURL(new Blob([payload.content], { type: payload.mimeType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${filename.replace(/\.ics$/i, "") || "event"}.ics`;
  anchor.hidden = true;
  try {
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}
