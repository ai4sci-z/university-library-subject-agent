import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// 全站统一的操作反馈浮层。
//
// 为什么不能把「已删除」「保存成功」直接渲染在页面里：内联提示会挤占版面、
// 把下方内容整体推走（布局跳动），而且不会自己消失——用户过一会儿再看到那句
// 「活动及其报名记录已删除」，会以为又出了一次事。操作反馈属于瞬时信息，
// 应该浮在页面之上、几秒后自行退场，不参与文档流。
export function useToast() {
  const [message, setMessage] = useState("");
  const [tone, setTone] = useState<"ok" | "warn">("ok");
  const timer = useRef<number | undefined>(undefined);

  const show = (text: string, nextTone: "ok" | "warn" = "ok") => {
    setMessage(text);
    setTone(nextTone);
    window.clearTimeout(timer.current);
    if (text) timer.current = window.setTimeout(() => setMessage(""), 3200);
  };

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // 挂到 body 上：管理端主区有 overflow:auto，提示留在里面会被裁掉或跟着滚动
  const node = message
    ? createPortal(
        <div className={`app-toast ${tone}`} role="status" aria-live="polite">{message}</div>,
        document.body
      )
    : null;

  return { toast: show, toastNode: node, toastMessage: message };
}
