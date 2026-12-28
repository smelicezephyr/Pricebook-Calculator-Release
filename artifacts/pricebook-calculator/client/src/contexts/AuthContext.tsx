import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { observeSessionWorkspace } from "@/lib/workspaceContext";
import type { Entitlements } from "@shared/billing";

const AUTH_MARKER_KEY = "pricebookcalc.authenticated";

export function clearAuthSessionMarker() {
  try {
    window.sessionStorage.removeItem(AUTH_MARKER_KEY);
  } catch {
    // Session storage may be unavailable in hardened browser contexts.
  }
}

export interface CurrentUser {
  entitlements?: Entitlements | null;
  workspaceRole?: "owner" | "admin" | "member" | null;
  id: number;
  googleId: string | null;
  email: string;
  name: string;
  avatarUrl: string | null;
  role: "everyone" | "user" | "manager" | "admin";
  pushPermission: "both" | "reprice_only" | "add_new_only" | "none";
  emailNotifications: boolean;
  createdAt: string | null;
  platformRole: "none" | "super_admin";
  isPlatformOwner?: boolean;
  platformAdminConfigured?: boolean;
  appStatus: "active" | "suspended";
  clerkUserId: string | null;
  workspace: {
    id: number;
    name: string;
    onboardingStatus: "not_started" | "in_progress" | "complete";
    onboardingStep: number;
    tenantCount: number;
    status: "active" | "suspended";
  } | null;
}

interface AuthContextType {
  user: CurrentUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isAdmin: boolean;
  isManager: boolean;
  isUserOrAdmin: boolean;
  isReporting: boolean;
  isPriceGated: boolean;
  isEveryone: boolean;
  hasPushAccess: boolean;
  resolvedPushPermission: "both" | "reprice_only" | "add_new_only" | "none";
  authCheckFailed: boolean;
  authErrorMessage: string | null;
  sessionExpired: boolean;
  isSuperAdmin: boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { data: user, isLoading, error } = useQuery<CurrentUser | null>({
    queryKey: ["/api/auth/me"],
    refetchInterval: 30_000,
    queryFn: async () => {
      const res = await fetch("/api/auth/me", { credentials: "include" });
      if (res.status === 401) return null;
      if (res.status === 409 || res.status === 403) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || "We couldn't verify this account.");
      }
      if (!res.ok) throw new Error("Unable to check your sign-in session");
      const session: CurrentUser = await res.json();
      // A session on another workspace never replaces what this page is showing.
      if (!observeSessionWorkspace(session.workspace?.id ?? null)) {
        return queryClient.getQueryData<CurrentUser>(["/api/auth/me"]) ?? session;
      }
      return session;
    },
    refetchOnWindowFocus: "always",
    staleTime: 60_000,
    retry: false,
  });

  const resolvedUser = user ?? null;
  const authErrorMessage = !isLoading && error instanceof Error ? error.message : null;
  const authCheckFailed = Boolean(authErrorMessage);
  const [sessionExpired, setSessionExpired] = useState(false);

  useEffect(() => {
    if (isLoading) return;
    try {
      if (resolvedUser) {
        window.sessionStorage.setItem(AUTH_MARKER_KEY, "1");
        setSessionExpired(false);
      } else {
        setSessionExpired(window.sessionStorage.getItem(AUTH_MARKER_KEY) === "1");
      }
    } catch {
      setSessionExpired(false);
    }
  }, [isLoading, resolvedUser]);

  const isAdmin = resolvedUser?.role === "admin";
  const isManager = resolvedUser?.role === "manager";
  const isUserOrAdmin = resolvedUser?.role === "user" || resolvedUser?.role === "manager" || resolvedUser?.role === "admin";
  const validPushPerms = new Set(["both", "reprice_only", "add_new_only", "none"]);
  const resolvedPushPermission: "both" | "reprice_only" | "add_new_only" | "none" = isAdmin
    ? "both"
    : !isUserOrAdmin
      ? "none"
      : (resolvedUser?.pushPermission && validPushPerms.has(resolvedUser.pushPermission)
          ? resolvedUser.pushPermission
          : "none");
  const hasPushAccess = isAdmin || (isUserOrAdmin && resolvedPushPermission !== "none");

  return (
    <AuthContext.Provider
      value={{
        user: resolvedUser,
        isLoading,
        isAuthenticated: !!resolvedUser,
        isAdmin,
        isManager,
        isUserOrAdmin,
        isReporting: isAdmin || isManager,
        isPriceGated: false,
        isEveryone: resolvedUser?.role === "everyone",
        hasPushAccess,
        resolvedPushPermission,
        authCheckFailed,
        authErrorMessage,
        sessionExpired,
        isSuperAdmin: resolvedUser?.platformRole === "super_admin" && resolvedUser?.appStatus === "active",
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
