import type { HTMLAttributes, PropsWithChildren, ReactNode } from "react";

type GridVariant = "dashboard" | "charts" | "information" | "activity";

function joinClassNames(...values: Array<string | undefined>) {
  return values.filter(Boolean).join(" ");
}

type AdminResponsiveGridProps = PropsWithChildren<
  HTMLAttributes<HTMLDivElement> & { variant?: GridVariant }
>;

export function AdminResponsiveGrid({
  variant = "dashboard",
  className,
  children,
  ...props
}: AdminResponsiveGridProps) {
  return (
    <div
      {...props}
      className={joinClassNames("admin-responsive-grid", `admin-responsive-grid--${variant}`, className)}
      data-admin-responsive-grid={variant}
    >
      {children}
    </div>
  );
}

type ChartPanelProps = PropsWithChildren<
  HTMLAttributes<HTMLElement> & { title: ReactNode }
>;

export function ChartPanel({ title, className, children, ...props }: ChartPanelProps) {
  return (
    <section
      {...props}
      className={joinClassNames("admin-chart", "admin-responsive-chart-panel", className)}
      data-admin-chart-panel
    >
      <h3>{title}</h3>
      {children}
    </section>
  );
}

export function AdminChartViewport({ className, children, ...props }: PropsWithChildren<HTMLAttributes<HTMLDivElement>>) {
  return (
    <div {...props} className={joinClassNames("admin-responsive-chart", className)} data-admin-chart-viewport>
      {children}
    </div>
  );
}

export function AdminActionArea({ className, children, ...props }: PropsWithChildren<HTMLAttributes<HTMLDivElement>>) {
  return (
    <div {...props} className={joinClassNames("admin-responsive-action-area", className)}>
      {children}
    </div>
  );
}

export function AdminInfoGrid({ className, children, ...props }: PropsWithChildren<HTMLAttributes<HTMLDivElement>>) {
  return (
    <div {...props} className={joinClassNames("admin-responsive-info-grid", className)} data-admin-info-grid>
      {children}
    </div>
  );
}
