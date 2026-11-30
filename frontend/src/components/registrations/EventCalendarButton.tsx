import { useId } from "react";
import { useMutation } from "@tanstack/react-query";
import { CalendarPlus, Download } from "lucide-react";
import { api, canUseApi } from "@/lib/api";
import { downloadEventCalendar } from "@/lib/eventRegistrations";
import "./registrations.css";

export function EventCalendarButton({ eventId, published }: { eventId: number; published: boolean }) {
  const feedbackId = useId();
  const download = useMutation({
    mutationFn: async () => {
      if (!canUseApi() || !published) throw new Error("该活动暂不支持日历下载。");
      downloadEventCalendar(await api.events.calendar.query({ id: eventId }));
    }
  });
  if (!published || !canUseApi()) return null;
  return <div className="attendee-command">
    <button type="button" className="outline-btn attendee-icon-button" onClick={() => download.mutate()} disabled={download.isPending}
      aria-busy={download.isPending} aria-describedby={download.isError ? feedbackId : undefined}>
      {download.isPending ? <Download size={16} aria-hidden="true" /> : <CalendarPlus size={16} aria-hidden="true" />}
      {download.isPending ? "正在下载…" : "下载日历"}
    </button>
    {download.isError ? <p id={feedbackId} className="attendee-error" role="alert">{download.error.message || "日历下载失败，请重试。"}</p> : null}
    {download.isSuccess ? <p className="attendee-unavailable" role="status">日历文件已生成</p> : null}
  </div>;
}
