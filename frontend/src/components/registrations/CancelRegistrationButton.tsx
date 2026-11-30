import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { XCircle } from "lucide-react";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useToast } from "@/hooks/useToast";
import { api, canUseApi } from "@/lib/api";
import { invalidateRegistrationQueries } from "@/lib/eventRegistrations";
import "./registrations.css";

export function CancelRegistrationButton({ registrationId, submissionVersion, eventTitle, canCancel }: {
  registrationId: number; submissionVersion: number; eventTitle: string; canCancel: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [confirmedVersion, setConfirmedVersion] = useState(submissionVersion);
  const client = useQueryClient();
  const { showToast } = useToast();
  const cancel = useMutation({
    mutationFn: () => {
      if (!canUseApi() || !canCancel) throw new Error("当前报名已不能取消，请刷新后查看。");
      return api.registrations.cancel.mutate({ id: registrationId, submissionVersion: confirmedVersion });
    },
    onSuccess: async () => {
      setOpen(false);
      showToast("报名已取消");
      await invalidateRegistrationQueries(client);
    },
    onError: (error) => {
      showToast(error.message || "取消失败，请稍后重试。");
      void invalidateRegistrationQueries(client);
    }
  });
  if (!canUseApi()) return null;
  return <>
    <button type="button" className="outline-btn attendee-icon-button" disabled={!canCancel || cancel.isPending}
      onClick={() => { cancel.reset(); setConfirmedVersion(submissionVersion); setOpen(true); }}><XCircle size={16} aria-hidden="true" />取消报名</button>
    <ResponsiveFormDialog open={open} title="取消活动报名" description={eventTitle} size="compact"
      dismissible={!cancel.isPending} onClose={() => setOpen(false)}
      actions={<>
        <button type="button" className="outline-btn" disabled={cancel.isPending} onClick={() => setOpen(false)}>保留报名</button>
        <button type="button" className="btn primary" disabled={!canCancel || cancel.isPending} onClick={() => cancel.mutate()} aria-busy={cancel.isPending}>
          {cancel.isPending ? "正在取消…" : "确认取消报名"}
        </button>
      </>}>
      <p className="attendee-confirmation">取消后将释放报名名额。重新报名需在活动开放且报名未截止时提交，并重新等待审核。</p>
      {!canCancel ? <p className="attendee-error" role="alert">当前报名已不能取消，请关闭后查看最新状态。</p> : null}
      {cancel.isError ? <p className="attendee-error" role="alert">{cancel.error.message || "取消失败，请稍后重试。"}</p> : null}
    </ResponsiveFormDialog>
  </>;
}
