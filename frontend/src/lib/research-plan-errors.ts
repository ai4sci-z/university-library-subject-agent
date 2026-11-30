import { TRPCClientError } from "@trpc/client";

export function isResearchPlanContentUnavailable(cause: unknown): cause is Error {
  return cause instanceof TRPCClientError
    && cause.data?.code === "CONFLICT"
    && cause.data?.businessReason === "research_plan_content_unavailable";
}
