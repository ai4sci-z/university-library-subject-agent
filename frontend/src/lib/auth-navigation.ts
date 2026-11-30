export type LoginRole = "user" | "expert" | "admin";

type LoginNavigationOptions = {
  returnTo?: string | null;
  role?: LoginRole;
  reason?: string;
};

export function sanitizeReturnTo(value: string | null | undefined, fallback = "/"): string {
  const candidate = value?.trim();
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//")) return fallback;
  try {
    const parsed = new URL(candidate, "https://subject-agent.local");
    if (parsed.origin !== "https://subject-agent.local" || parsed.pathname === "/login") return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

export function buildLoginUrl({ returnTo, role, reason }: LoginNavigationOptions = {}): string {
  const params = new URLSearchParams();
  if (returnTo) params.set("returnTo", sanitizeReturnTo(returnTo));
  if (role && role !== "user") params.set("role", role);
  if (reason) params.set("reason", reason);
  const query = params.toString();
  return query ? `/login?${query}` : "/login";
}

export function roleSatisfiesLoginRequest(
  currentRole: LoginRole | "guest" | null | undefined,
  requestedRole: LoginRole
): boolean {
  if (!currentRole || currentRole === "guest") return false;
  if (requestedRole === "admin") return currentRole === "admin";
  if (requestedRole === "expert") return currentRole === "expert" || currentRole === "admin";
  return true;
}
