import { clerkClient } from "@clerk/express";
import type { Request, RequestHandler } from "express";
import { AccountLinkRequiredError, storage } from "./storage";
import type { User } from "@shared/schema";
import { pool } from "./db";
import { acceptInvitation, InvitationError } from "./workspaceInvitations";

export type SafeClerkAuthStatus =
  | "authenticated"
  | "unauthenticated"
  | "null_auth_state"
  | "unavailable";

export interface SafeClerkAuthResult {
  status: SafeClerkAuthStatus;
  userId: string | null;
  sessionId: string | null;
  sessionClaims: Record<string, unknown> | null;
}

const clerkAuthCache = new WeakMap<Request, SafeClerkAuthResult>();

/**
 * Clears any stale Clerk-backed identity and derived workspace context from the request
 * so downstream middleware can never honor or restore unverified owner/admin/workspace access.
 */
export function clearStaleClerkIdentity(req: Request): void {
  req.user = undefined;
  req.workspace = undefined;
}

/**
 * Safely reads Clerk authentication state ONCE per request without throwing
 * `TypeError: Cannot read properties of null (reading 'tokenType')` when
 * Clerk's `requestState.toAuth()` returns `null` (e.g., during handshake/session refresh).
 * - Evaluates `req.auth()` at most once per HTTP request (memoized via WeakMap).
 * - Strictly requires `tokenType === "session_token"`, `isAuthenticated === true`,
 *   non-pending `sessionStatus`, and a valid non-empty `userId`.
 * - Rejects missing, undefined, null, malformed, or non-session token types.
 * - Never swallows unexpected SDK errors thrown by `req.auth()`.
 * - Never exposes tokens, cookies, or raw credentials.
 */
export function getSafeClerkAuth(req: Request): SafeClerkAuthResult {
  const cached = clerkAuthCache.get(req);
  if (cached) return cached;

  const rawAuthFn = (req as { auth?: unknown }).auth;
  if (typeof rawAuthFn !== "function") {
    const unavailable: SafeClerkAuthResult = {
      status: "unavailable",
      userId: null,
      sessionId: null,
      sessionClaims: null,
    };
    clerkAuthCache.set(req, unavailable);
    return unavailable;
  }

  // Evaluate req.auth() strictly once. Any unexpected SDK error propagates normally.
  const rawAuthObject = (rawAuthFn as () => unknown)() as
    | {
        tokenType?: unknown;
        isAuthenticated?: unknown;
        sessionStatus?: unknown;
        userId?: unknown;
        sessionId?: unknown;
        sessionClaims?: unknown;
      }
    | null
    | undefined;

  if (rawAuthObject === null || rawAuthObject === undefined) {
    const nullState: SafeClerkAuthResult = {
      status: "null_auth_state",
      userId: null,
      sessionId: null,
      sessionClaims: null,
    };
    clerkAuthCache.set(req, nullState);
    return nullState;
  }

  if (typeof rawAuthObject !== "object") {
    const malformed: SafeClerkAuthResult = {
      status: "unauthenticated",
      userId: null,
      sessionId: null,
      sessionClaims: null,
    };
    clerkAuthCache.set(req, malformed);
    return malformed;
  }

  // Strictly require Clerk session_token, explicit isAuthenticated === true, non-pending status, and non-empty userId
  const tokenTypeValid = rawAuthObject.tokenType === "session_token";
  const explicitlyAuthenticated = rawAuthObject.isAuthenticated === true;
  const notPending = rawAuthObject.sessionStatus !== "pending";
  const userId =
    typeof rawAuthObject.userId === "string" && rawAuthObject.userId.trim().length > 0
      ? rawAuthObject.userId
      : null;

  if (!tokenTypeValid || !explicitlyAuthenticated || !notPending || !userId) {
    const unauthenticated: SafeClerkAuthResult = {
      status: "unauthenticated",
      userId: null,
      sessionId: null,
      sessionClaims: null,
    };
    clerkAuthCache.set(req, unauthenticated);
    return unauthenticated;
  }

  const sessionId =
    typeof rawAuthObject.sessionId === "string" && rawAuthObject.sessionId.trim().length > 0
      ? rawAuthObject.sessionId
      : null;
  const sessionClaims =
    rawAuthObject.sessionClaims && typeof rawAuthObject.sessionClaims === "object"
      ? (rawAuthObject.sessionClaims as Record<string, unknown>)
      : null;

  const result: SafeClerkAuthResult = {
    status: "authenticated",
    userId,
    sessionId,
    sessionClaims,
  };
  clerkAuthCache.set(req, result);
  return result;
}

function toRequestUser(user: User): Express.User {
  return {
    id: user.id,
    clerkUserId: user.clerkUserId,
    platformRole: user.platformRole,
    appStatus: user.appStatus,
    googleId: user.googleId,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    role: user.role,
    pushPermission: user.pushPermission,
    emailNotifications: user.emailNotifications,
    createdAt: user.createdAt,
  };
}

const SUPPORTED_GOOGLE_PROVIDERS = new Set(["oauth_google", "google"]);

export class AmbiguousExternalIdentityError extends Error {
  constructor() {
    super("Multiple conflicting verified Google identities were returned for this account. Contact an administrator.");
    this.name = "AmbiguousExternalIdentityError";
  }
}

export interface ClerkExternalAccountLike {
  provider?: string | null;
  providerUserId?: string | null;
  verification?: { status?: string | null } | null;
}

/**
 * Extracts a single verified Google provider user identifier from Clerk's
 * trusted server-side externalAccounts list.
 * - Accepts recognized Google providers ("oauth_google", plus legacy "google").
 * - Requires verification.status === "verified".
 * - Requires a non-empty providerUserId (preserved verbatim without normalization).
 * - Fails closed if multiple distinct verified Google providerUserIds exist.
 */
export function extractVerifiedGoogleProviderId(
  externalAccounts: readonly ClerkExternalAccountLike[] | null | undefined,
): string | null {
  if (!Array.isArray(externalAccounts) || externalAccounts.length === 0) {
    return null;
  }
  const verifiedIds = new Set<string>();
  for (const account of externalAccounts) {
    const provider = typeof account?.provider === "string" ? account.provider : "";
    if (!SUPPORTED_GOOGLE_PROVIDERS.has(provider)) continue;
    if (account?.verification?.status !== "verified") continue;
    const rawId = typeof account?.providerUserId === "string" ? account.providerUserId : "";
    if (rawId.trim().length === 0) continue;
    verifiedIds.add(rawId);
  }
  if (verifiedIds.size > 1) {
    throw new AmbiguousExternalIdentityError();
  }
  return verifiedIds.size === 1 ? Array.from(verifiedIds)[0] : null;
}

export async function recordClerkLoginSession(req: any, user: Express.User, sessionId: string | null | undefined) {
  if (!sessionId) return;
  if (req.session?.recordedClerkSessionId === sessionId && req.session?.recordedClerkUserId === user.id) {
    return;
  }
  try {
    await pool.query(
      `INSERT INTO login_events (user_id, user_email, user_name, clerk_session_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, clerk_session_id) WHERE clerk_session_id IS NOT NULL DO NOTHING`,
      [user.id, user.email, user.name, sessionId],
    );
    if (req.session) {
      req.session.recordedClerkSessionId = sessionId;
      req.session.recordedClerkUserId = user.id;
    }
  } catch (err) {
    console.error("[Auth] Failed to record Clerk login event:", err);
  }
}

export const PUBLIC_UNAUTHENTICATED_API_ROUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["/version", new Set(["GET", "HEAD"])],
  ["/config/smtp-status", new Set(["GET", "HEAD"])],
  ["/public/pricing", new Set(["GET", "HEAD"])],
  ["/public/pricing/intent", new Set(["POST"])],
  ["/public/inquiries", new Set(["POST"])],
]);

export const PUBLIC_UNAUTHENTICATED_API_PATHS = new Set(PUBLIC_UNAUTHENTICATED_API_ROUTES.keys());

export function isPublicUnauthenticatedApiRequest(method: string | undefined, path: string): boolean {
  const allowedMethods = PUBLIC_UNAUTHENTICATED_API_ROUTES.get(path);
  if (!allowedMethods) return false;
  return allowedMethods.has((method || "GET").toUpperCase());
}

export const bridgeClerkUser: RequestHandler = async (req, res, next) => {
  if (isPublicUnauthenticatedApiRequest(req.method, req.path)) return next();

  let clerkAuth: SafeClerkAuthResult;
  try {
    clerkAuth = getSafeClerkAuth(req);
  } catch (error) {
    return next(error);
  }

  const { userId: clerkUserId, sessionId } = clerkAuth;
  if (clerkAuth.status !== "authenticated" || !clerkUserId) {
    // Fail closed identically across ALL environments: whenever a Clerk-backed req.user
    // exists and Clerk auth is unavailable, null, pending, invalid, or unauthenticated,
    // clear the stale identity and any derived workspace context immediately.
    if (req.user?.clerkUserId) {
      clearStaleClerkIdentity(req);
    }
    return next();
  }

  try {
    const existing = await storage.getUserByClerkId(clerkUserId);
    if (existing) {
      req.user = toRequestUser(existing);
      void recordClerkLoginSession(req, req.user, sessionId);
      return next();
    }

    const clerkUser = await clerkClient.users.getUser(clerkUserId);
    const primaryEmail = clerkUser.primaryEmailAddress;
    if (!primaryEmail || primaryEmail.verification?.status !== "verified") {
      return res.status(403).json({
        code: "verified_email_required",
        message: "Verify your email with your sign-in provider before continuing.",
      });
    }

    const verifiedGoogleId = extractVerifiedGoogleProviderId(clerkUser.externalAccounts);
    if(req.session.pendingWorkspaceInvite) {
      const accepted=await acceptInvitation(req.session.pendingWorkspaceInvite,{
        clerkUserId,email:primaryEmail.emailAddress,name:clerkUser.fullName||primaryEmail.emailAddress,
        avatarUrl:clerkUser.imageUrl,
      });
      const invitedUser=await storage.getUserById(accepted.userId);
      if(!invitedUser)throw new Error("Invited account could not be loaded.");
      req.session.activeWorkspaceId=accepted.workspaceId;
      delete req.session.billingCustomerPreview;
      delete req.session.pendingWorkspaceInvite;
      req.session.acceptedWorkspaceInvite=accepted;
      req.user=toRequestUser(invitedUser);
      void recordClerkLoginSession(req, req.user, sessionId);
      return next();
    }
    const {rows:[launch]}=await pool.query("SELECT public_registration_open FROM billing_launch_state WHERE id=1");
    if(!launch?.public_registration_open){
      const {rows:[legacy]}=await pool.query("SELECT id FROM users WHERE lower(email)=lower($1)",[primaryEmail.emailAddress]);
      if(!legacy)return res.status(403).json({code:"registration_closed",message:"Pricebook Calc is preparing for launch. New workspace registration is not open yet. Existing accounts can still sign in."});
    }
    const localUser = await storage.upsertClerkUser({
      clerkUserId,
      googleId: verifiedGoogleId,
      email: primaryEmail.emailAddress,
      name: clerkUser.fullName || primaryEmail.emailAddress,
      avatarUrl: clerkUser.imageUrl || undefined,
    });

    req.user = toRequestUser(localUser);
    void recordClerkLoginSession(req, req.user, sessionId);
    return next();
  } catch (error) {
    if(error instanceof InvitationError)
      return res.status(error.status).json({code:error.code,message:error.message});
    if (error instanceof AccountLinkRequiredError || error instanceof AmbiguousExternalIdentityError) {
      return res.status(409).json({
        code: "account_link_required",
        message: error.message,
      });
    }
    return next(error);
  }
};
