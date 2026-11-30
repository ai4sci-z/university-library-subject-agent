import { useCallback } from "react";
import { useNavigate } from "react-router";
import { buildLoginUrl, type LoginRole } from "@/lib/auth-navigation";

type RequireAuthOptions = {
  returnTo: string;
  role?: LoginRole;
};

export function useRequireAuth(isAuthed: boolean) {
  const navigate = useNavigate();

  return useCallback(({ returnTo, role }: RequireAuthOptions): boolean => {
    if (isAuthed) return true;
    navigate(buildLoginUrl({ returnTo, role }));
    return false;
  }, [isAuthed, navigate]);
}
