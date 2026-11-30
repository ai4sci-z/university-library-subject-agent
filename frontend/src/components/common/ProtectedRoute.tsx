import type { ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { useAuth } from "@/hooks/useAuth";
import { buildLoginUrl } from "@/lib/auth-navigation";

function useCurrentTarget() {
  const location = useLocation();
  return `${location.pathname}${location.search}${location.hash}`;
}

export function AuthedRoute({ children }: { children?: ReactNode }) {
  const { isAuthed } = useAuth();
  const returnTo = useCurrentTarget();
  return isAuthed ? (children ?? <Outlet />) : <Navigate to={buildLoginUrl({ returnTo })} replace />;
}

export function AdminRoute({ children }: { children?: ReactNode }) {
  const { isAdmin } = useAuth();
  const returnTo = useCurrentTarget();
  return isAdmin ? (children ?? <Outlet />) : <Navigate to={buildLoginUrl({ returnTo, role: "admin" })} replace />;
}

export function ExpertRoute({ children }: { children?: ReactNode }) {
  const { isAdmin, isExpert } = useAuth();
  const returnTo = useCurrentTarget();
  return isAdmin || isExpert ? (children ?? <Outlet />) : <Navigate to={buildLoginUrl({ returnTo, role: "expert" })} replace />;
}
