import { useToast as useAppToast } from "@/components/common/Toast";

// 兼容旧页面的 showToast 命名，同时复用全站挂载到 body 的统一反馈浮层。
export function useToast() {
  const { toast: showToast, toastNode, toastMessage } = useAppToast();
  return { showToast, toastNode, toastMessage };
}
