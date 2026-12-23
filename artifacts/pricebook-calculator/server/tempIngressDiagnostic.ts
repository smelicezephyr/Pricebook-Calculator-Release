import type { Express, Request, RequestHandler, Response } from "express";
import { isIP } from "node:net";
import { getAuth } from "@clerk/express";
import { requirePlatformOwner, requireRecentSignIn } from "./platformSecurity";
import {
  DEFAULT_TRUSTED_PROXY_HOPS,
  getRateLimitConfig,
  isTrustedProxyPeerAddress,
  resolveInquiryEnvironment,
  resolveTrustedClientIp,
} from "./salesInquiries";

/**
 * TEMPORARY DIAGNOSTIC MODULE (Phase 6G.12B / 6G.12B.1)
 *
 * Strictly read-only, fail-closed, immutable-window production ingress topology diagnostic
 * for canonical Platform Owner empirical verification of X-Forwarded-For and socket peer
 * behavior across production origins prior to Gate A configuration.
 *
 * Retirement: Delete this file and its single registerTempIngressDiagnostic(app) call
 * in Phase 6G.12C immediately after owner measurements are recorded.
 */

export const TEMP_INGRESS_DIAGNOSTIC_PATH = "/api/platform-admin/diagnostics/ingress-topology" as const;
export const TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS = 60 * 60 * 1000; // 60 minutes hard cap
export const TEMP_INGRESS_DIAGNOSTIC_MAX_AUTH_AGE_SEC = 600; // 10 minutes
export const TEMP_INGRESS_DIAGNOSTIC_MAX_FVA_MIN = 10; // 10 minutes

// Strict ISO 8601 UTC timestamp format (must explicitly end in Z or +00:00)
const STRICT_UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/;

export interface TempIngressDiagnosticGateResult {
  active: boolean;
  reason:
    | "active"
    | "disabled"
    | "non_production_environment"
    | "missing_activation"
    | "invalid_activation"
    | "activation_in_future"
    | "missing_expiration"
    | "invalid_expiration"
    | "expiration_not_after_activation"
    | "window_too_long"
    | "expired";
  activatedAtIso: string | null;
  expiresAtIso: string | null;
}

/**
 * Evaluates the immutable, bounded temporary diagnostic activation window.
 *
 * Security invariants:
 * - Requires explicit ENABLE_TEMP_INGRESS_DIAGNOSTIC === "true".
 * - Requires server-authoritative production environment.
 * - Requires BOTH TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT and TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT
 *   in strict ISO 8601 UTC format.
 * - Total configured window (expiresMs - activatedMs) MUST be > 0 and <= 60 minutes.
 *   An initially oversized window NEVER becomes valid as time advances.
 * - Activation timestamp MUST NOT be in the future (activatedMs <= nowMs).
 * - Current time MUST fall strictly within [activatedMs, expiresMs).
 * - No automatic renewal or sliding expiration; restarts/new Autoscale instances read the
 *   exact same immutable timestamps.
 */
export function evaluateTempIngressDiagnosticGate(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): TempIngressDiagnosticGateResult {
  if (env.ENABLE_TEMP_INGRESS_DIAGNOSTIC !== "true") {
    return { active: false, reason: "disabled", activatedAtIso: null, expiresAtIso: null };
  }

  if (resolveInquiryEnvironment() !== "production") {
    return { active: false, reason: "non_production_environment", activatedAtIso: null, expiresAtIso: null };
  }

  const rawActivated = env.TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT?.trim() ?? "";
  if (!rawActivated) {
    return { active: false, reason: "missing_activation", activatedAtIso: null, expiresAtIso: null };
  }
  if (!STRICT_UTC_ISO_RE.test(rawActivated)) {
    return { active: false, reason: "invalid_activation", activatedAtIso: null, expiresAtIso: null };
  }
  const activatedMs = Date.parse(rawActivated);
  if (!Number.isFinite(activatedMs)) {
    return { active: false, reason: "invalid_activation", activatedAtIso: null, expiresAtIso: null };
  }

  const rawExpires = env.TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT?.trim() ?? "";
  if (!rawExpires) {
    return { active: false, reason: "missing_expiration", activatedAtIso: null, expiresAtIso: null };
  }
  if (!STRICT_UTC_ISO_RE.test(rawExpires)) {
    return { active: false, reason: "invalid_expiration", activatedAtIso: null, expiresAtIso: null };
  }
  const expiresMs = Date.parse(rawExpires);
  if (!Number.isFinite(expiresMs)) {
    return { active: false, reason: "invalid_expiration", activatedAtIso: null, expiresAtIso: null };
  }

  // Validate immutable window bounds FIRST so oversized or inverted windows fail permanently
  const totalWindowMs = expiresMs - activatedMs;
  if (totalWindowMs <= 0) {
    return { active: false, reason: "expiration_not_after_activation", activatedAtIso: null, expiresAtIso: null };
  }
  if (totalWindowMs > TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS) {
    return { active: false, reason: "window_too_long", activatedAtIso: null, expiresAtIso: null };
  }

  if (activatedMs > nowMs) {
    return { active: false, reason: "activation_in_future", activatedAtIso: null, expiresAtIso: null };
  }

  if (nowMs >= expiresMs) {
    return { active: false, reason: "expired", activatedAtIso: null, expiresAtIso: null };
  }

  return {
    active: true,
    reason: "active",
    activatedAtIso: new Date(activatedMs).toISOString(),
    expiresAtIso: new Date(expiresMs).toISOString(),
  };
}

export interface DiagnosticRecentSignInResult {
  allowed: boolean;
  reason:
    | "valid_recent_auth"
    | "missing_claims"
    | "invalid_fva"
    | "invalid_auth_time"
    | "future_auth_time"
    | "stale_auth"
    | "conflicting_auth_age"
    | "missing_freshness_evidence";
}

/**
 * Diagnostic-specific strict fresh-authentication verifier (does not alter shared
 * platformSecurity.requireRecentSignIn).
 *
 * Rejects missing claims, malformed/non-numeric claims, future auth_time, stale claims,
 * negative fva values other than Clerk's documented -1 ("disabled/unavailable"), and any
 * conflicting authentication-age evidence where one claim is fresh and another is stale/future.
 */
export function evaluateDiagnosticRecentSignIn(
  claims: { fva?: unknown; auth_time?: unknown } | null | undefined,
  nowMs: number = Date.now(),
): DiagnosticRecentSignInResult {
  if (!claims || typeof claims !== "object") {
    return { allowed: false, reason: "missing_claims" };
  }

  const nowSec = nowMs / 1000;

  // Evaluate fva if present
  let fvaState: "absent" | "disabled_sentinel" | "fresh" | "stale" = "absent";
  if (claims.fva !== undefined && claims.fva !== null) {
    if (!Array.isArray(claims.fva) || claims.fva.length === 0) {
      return { allowed: false, reason: "invalid_fva" };
    }
    const fvaFirst = claims.fva[0];
    if (typeof fvaFirst !== "number" || !Number.isFinite(fvaFirst)) {
      return { allowed: false, reason: "invalid_fva" };
    }
    if (fvaFirst === -1) {
      // Clerk documented sentinel when factor verification age tracking is disabled
      fvaState = "disabled_sentinel";
    } else if (fvaFirst < 0) {
      return { allowed: false, reason: "invalid_fva" };
    } else if (fvaFirst <= TEMP_INGRESS_DIAGNOSTIC_MAX_FVA_MIN) {
      fvaState = "fresh";
    } else {
      fvaState = "stale";
    }
  }

  // Evaluate auth_time if present
  let authTimeState: "absent" | "fresh" | "stale" = "absent";
  if (claims.auth_time !== undefined && claims.auth_time !== null) {
    if (typeof claims.auth_time !== "number" || !Number.isFinite(claims.auth_time)) {
      return { allowed: false, reason: "invalid_auth_time" };
    }
    const ageSec = nowSec - claims.auth_time;
    if (ageSec < 0) {
      return { allowed: false, reason: "future_auth_time" };
    }
    authTimeState = ageSec <= TEMP_INGRESS_DIAGNOSTIC_MAX_AUTH_AGE_SEC ? "fresh" : "stale";
  }

  // Reject conflicting freshness evidence (one fresh, the other stale)
  if ((fvaState === "fresh" && authTimeState === "stale") || (authTimeState === "fresh" && fvaState === "stale")) {
    return { allowed: false, reason: "conflicting_auth_age" };
  }

  if (fvaState === "stale" || authTimeState === "stale") {
    return { allowed: false, reason: "stale_auth" };
  }

  if (fvaState === "fresh" || authTimeState === "fresh") {
    return { allowed: true, reason: "valid_recent_auth" };
  }

  return { allowed: false, reason: "missing_freshness_evidence" };
}

function normalizeDiagnosticIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("::ffff:")) {
    const v4 = trimmed.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return trimmed;
}

function inspectConfiguredProxyHops(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS?.trim() ?? "";
  if (!raw) {
    return {
      present: false,
      valid: false,
      value: null as number | null,
      effectiveDefaultWhenUnset: DEFAULT_TRUSTED_PROXY_HOPS,
    };
  }
  if (!/^\d+$/.test(raw)) {
    return {
      present: true,
      valid: false,
      value: null as number | null,
      effectiveDefaultWhenUnset: DEFAULT_TRUSTED_PROXY_HOPS,
    };
  }
  const n = Number(raw);
  const valid = Number.isSafeInteger(n) && n >= 0 && n <= 5;
  return {
    present: true,
    valid,
    value: valid ? n : null,
    effectiveDefaultWhenUnset: DEFAULT_TRUSTED_PROXY_HOPS,
  };
}

function parseOrderedForwardedEntries(req: Request) {
  const xffHeader = req.headers["x-forwarded-for"];
  const rawJoined = Array.isArray(xffHeader) ? xffHeader.join(",") : xffHeader;
  const present = typeof rawJoined === "string" && rawJoined.length > 0;
  if (!present) {
    return {
      present: false,
      originalEntryCount: 0,
      entries: [] as Array<{
        originalIndex: number;
        indexFromRight: number;
        rawToken: string;
        normalizedIp: string | null;
        ipFamily: 0 | 4 | 6;
        malformed: boolean;
        isTrustedProxyPeer: boolean;
      }>,
    };
  }

  // Preserve EVERY original position including empty/malformed tokens without discarding
  const rawTokens = rawJoined.split(",");
  const count = rawTokens.length;
  const entries = rawTokens.map((token, idx) => {
    const trimmed = token.trim();
    const normalized = normalizeDiagnosticIp(trimmed);
    const family = (trimmed.length > 0 ? isIP(normalized) : 0) as 0 | 4 | 6;
    const malformed = family === 0;
    return {
      originalIndex: idx,
      indexFromRight: count - idx,
      rawToken: trimmed.slice(0, 128),
      normalizedIp: malformed ? null : normalized,
      ipFamily: family,
      malformed,
      isTrustedProxyPeer: malformed ? false : isTrustedProxyPeerAddress(normalized),
    };
  });

  return {
    present: true,
    originalEntryCount: count,
    entries,
  };
}

function applyAntiCacheHeaders(res: Response) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Vary", "Origin, Cookie, Authorization");
}

export interface TempIngressDiagnosticOptions {
  env?: () => NodeJS.ProcessEnv;
  nowMs?: () => number;
  ownerMiddleware?: RequestHandler;
  recentSignInMiddleware?: RequestHandler;
  getSessionClaims?: (req: Request) => { fva?: unknown; auth_time?: unknown } | null | undefined;
}

export function registerTempIngressDiagnostic(
  app: Express,
  opts: TempIngressDiagnosticOptions = {},
) {
  const getEnv = opts.env ?? (() => process.env);
  const getNowMs = opts.nowMs ?? (() => Date.now());
  const ownerMw = opts.ownerMiddleware ?? requirePlatformOwner;
  const recentMw = opts.recentSignInMiddleware ?? requireRecentSignIn;
  const extractClaims =
    opts.getSessionClaims ??
    ((req: Request) => getAuth(req)?.sessionClaims as { fva?: unknown; auth_time?: unknown } | null | undefined);

  const gateMiddleware: RequestHandler = (_req, res, next) => {
    applyAntiCacheHeaders(res);
    const gate = evaluateTempIngressDiagnosticGate(getEnv(), getNowMs());
    if (!gate.active) {
      return res.status(404).json({ message: "Not found." });
    }
    res.locals.tempIngressDiagnosticActivatedAt = gate.activatedAtIso;
    res.locals.tempIngressDiagnosticExpiresAt = gate.expiresAtIso;
    next();
  };

  const strictDiagnosticFreshAuthMw: RequestHandler = (req, res, next) => {
    const check = evaluateDiagnosticRecentSignIn(extractClaims(req), getNowMs());
    if (!check.allowed) {
      return res.status(403).json({
        code: "reauthentication_required",
        message: "This temporary diagnostic requires a verified fresh sign-in within 10 minutes.",
      });
    }
    next();
  };

  app.get(
    TEMP_INGRESS_DIAGNOSTIC_PATH,
    gateMiddleware,
    ownerMw,
    recentMw,
    strictDiagnosticFreshAuthMw,
    (req, res) => {
      applyAntiCacheHeaders(res);
      const env = getEnv();
      const environment = resolveInquiryEnvironment();

      const socketRaw = req.socket?.remoteAddress || "";
      const normalizedSocket = normalizeDiagnosticIp(socketRaw) || "unknown";
      const socketTrusted = isTrustedProxyPeerAddress(normalizedSocket);

      const configuredHopsMeta = inspectConfiguredProxyHops(env);
      let currentHopsUsed = DEFAULT_TRUSTED_PROXY_HOPS;
      let currentResolverError: string | null = null;
      let currentResolvedIp: string | null = null;
      try {
        const cfg = getRateLimitConfig(env);
        currentHopsUsed = cfg.trustedProxyHops;
        currentResolvedIp = resolveTrustedClientIp(req, cfg.trustedProxyHops);
      } catch (err) {
        currentResolverError = err instanceof Error ? err.message : "invalid_rate_limit_config";
      }

      const candidateResolvedClientIpByHopCount = {
        "1": resolveTrustedClientIp(req, 1),
        "2": resolveTrustedClientIp(req, 2),
        "3": resolveTrustedClientIp(req, 3),
        "4": resolveTrustedClientIp(req, 4),
        "5": resolveTrustedClientIp(req, 5),
      };

      const hostHeader = typeof req.headers.host === "string" ? req.headers.host.split(":")[0] : "";
      const requestHostname = hostHeader || req.hostname || "unknown";

      // Strictly approved minimal response payload — zero cookies, auth headers, tokens, secrets, or persistence
      return res.status(200).json({
        environment,
        requestHostname,
        socketPeer: {
          normalizedAddress: normalizedSocket,
          isTrustedProxyPeer: socketTrusted,
        },
        expressTrustProxy: req.app?.get?.("trust proxy") ?? null,
        configuredInquiryProxyHops: configuredHopsMeta,
        xForwardedFor: parseOrderedForwardedEntries(req),
        forwardedHeaderPresent: Boolean(req.headers["forwarded"]),
        candidateResolvedClientIpByHopCount,
        currentProductionResolverResult: {
          configuredHopsUsed: currentHopsUsed,
          resolvedClientIp: currentResolvedIp,
          configError: currentResolverError,
        },
        diagnosticActivatedAt: res.locals.tempIngressDiagnosticActivatedAt ?? null,
        diagnosticExpiresAt: res.locals.tempIngressDiagnosticExpiresAt ?? null,
      });
    },
  );
}
