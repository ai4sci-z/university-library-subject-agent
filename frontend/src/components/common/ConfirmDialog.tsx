import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

// 全站统一的二次确认弹窗：用于退出登录等需要防误触的操作。
// 遵循通行交互习惯：ESC 或点击遮罩取消，确认按钮默认聚焦，弹出时锁定背景滚动。
export function ConfirmDialog({
  open,
  title,
  description,
  confirmText = "确认",
  cancelText = "取消",
  tone = "default",
  onConfirm,
  onCancel
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  tone?: "default" | "subtle";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    confirmRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onCancel(); };
    document.addEventListener("keydown", onKey);
    // 背景锁定用 position:fixed 定住当前滚动位置：
    // 页面滚动条由 html{overflow-y:scroll} 常驻，宽度始终不变，因此不需要（也不能）
    // 再加 padding 补偿——加了反而会把居中的页面内容整体推偏，正是位移的来源。
    const scrollY = window.scrollY;
    const body = document.body;
    const previous = { position: body.style.position, top: body.style.top, width: body.style.width };
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.width = "100%";
    return () => {
      document.removeEventListener("keydown", onKey);
      body.style.position = previous.position;
      body.style.top = previous.top;
      body.style.width = previous.width;
      window.scrollTo(0, scrollY);
    };
  }, [open, onCancel]);
  if (!open) return null;
  // Portal 挂到 body：避免被导航栏等带 backdrop-filter/sticky 的祖先劫持 fixed 定位，保证视口正中
  return createPortal(
    <div className={`modal-backdrop ${tone === "subtle" ? "subtle" : ""}`} role="presentation" onClick={onCancel}>
      <div className="consult-modal confirm-dialog" role="alertdialog" aria-modal="true" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <h3>{title}</h3>
        {description ? <p>{description}</p> : null}
        <div className="confirm-actions">
          <button type="button" className="outline-btn" onClick={onCancel}>{cancelText}</button>
          <button type="button" className="btn primary" ref={confirmRef} onClick={onConfirm}>{confirmText}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}
