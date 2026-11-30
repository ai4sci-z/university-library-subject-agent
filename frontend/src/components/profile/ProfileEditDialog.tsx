import { type FormEventHandler, type ReactNode } from "react";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

export function ProfileEditDialog(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  formClassName?: string;
  testId?: string;
}) {
  return <ResponsiveFormDialog {...props} />;
}
