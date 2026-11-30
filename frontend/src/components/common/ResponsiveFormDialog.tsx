import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { type FormEventHandler, type ReactNode, useId, useRef } from "react";

type DialogSize = "compact" | "default" | "wide";

export interface ResponsiveFormDialogProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  actions?: ReactNode;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  size?: DialogSize;
  testId?: string;
  bodyClassName?: string;
  formClassName?: string;
  dismissible?: boolean;
}

export function ResponsiveFormDialog({
  open,
  title,
  description,
  onClose,
  children,
  actions,
  onSubmit,
  size = "default",
  testId,
  bodyClassName,
  formClassName = "admin-form-preview",
  dismissible = true
}: ResponsiveFormDialogProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const descriptionId = useId();

  const body = (
    <div
      ref={bodyRef}
      className={`responsive-form-dialog__body${bodyClassName ? ` ${bodyClassName}` : ""}`}
    >
      {children}
    </div>
  );
  const footer = actions ? <div className="responsive-form-dialog__actions">{actions}</div> : null;

  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => { if (!nextOpen && dismissible) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="responsive-form-dialog__overlay" data-testid={testId ? `${testId}-overlay` : undefined} />
        <Dialog.Content
          ref={contentRef}
          className={`responsive-form-dialog responsive-form-dialog--${size}`}
          data-testid={testId}
          aria-modal="true"
          aria-describedby={description ? descriptionId : undefined}
          onEscapeKeyDown={(event) => { if (!dismissible) event.preventDefault(); }}
          onPointerDownOutside={(event) => { if (!dismissible) event.preventDefault(); }}
          onInteractOutside={(event) => { if (!dismissible) event.preventDefault(); }}
          onOpenAutoFocus={(event) => {
            returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            event.preventDefault();
            window.requestAnimationFrame(() => {
              const bodyControl = bodyRef.current?.querySelector<HTMLElement>(
                "[autofocus], [data-dialog-autofocus], input:not([type='hidden']):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]"
              );
              const footerControl = contentRef.current?.querySelector<HTMLElement>(
                ".responsive-form-dialog__actions [data-dialog-autofocus], .responsive-form-dialog__actions button:not([disabled]), .responsive-form-dialog__actions a[href]"
              );
              (bodyControl ?? footerControl ?? contentRef.current)?.focus();
            });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocusRef.current?.focus();
          }}
        >
          <div className="responsive-form-dialog__header">
            <div>
              <Dialog.Title className="responsive-form-dialog__title">{title}</Dialog.Title>
              {description ? <Dialog.Description id={descriptionId} className="responsive-form-dialog__description">{description}</Dialog.Description> : null}
            </div>
            {dismissible ? <Dialog.Close asChild>
              <button type="button" className="responsive-form-dialog__close" aria-label="关闭弹窗">
                <X aria-hidden="true" size={20} strokeWidth={2} />
              </button>
            </Dialog.Close> : null}
          </div>
          {onSubmit ? (
            <form className={`responsive-form-dialog__frame ${formClassName}`} onSubmit={onSubmit}>
              {body}
              {footer}
            </form>
          ) : (
            <div className="responsive-form-dialog__frame">
              {body}
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
