import type { Express, Request, RequestHandler, Response } from "express";
import { isIP } from "node:net";
import { requirePlatformOwner, requireRecentSignIn } from "./platformSecurity";
import {
  DEFAULT_TRUSTED_PROXY_HOPS,
  getRateLimitConfig,
  isTrustedProxyPeerAddress,
  resolveInquiryEnvironment,
  resolveTrustedClientIp,
} from "./salesInquiries";

/**
 * TEMPORARY DIAGNOSTIC MODULE (Phase 6G.12B)
 *
 * Strictly read-only, fail-closed, time-bounded production ingress topology diagnostic
 * for canonical Platform Owner empirical verification of X-Forwarded-For and socket peer
 * behavior across production origins prior to Gate A configuration.
 *
 * Retirement: Delete this file and its single registerTempIngressDiagnostic(app) call
 * in Phase 6G.12C immediately after owner measurements are recorded.
 */

export const TEMP_INGRESS_DIAGNOSTIC_PATH = "/api/platform-admin/diagnostics/ingress-topology" as const;
export const TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS = 60 * 60 * 1000; // 60 minutes hard cap

// Strict ISO 8601 UTC timestamp format (must explicitly end in Z or +00:00)
const STRICT_UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/;

export interface TempIngressDiagnosticGateResult {
  active: boolean;
  reason:
    | "active"
    | "disabled"
    | "non_production_environment"
    | "missing_expiration"
    | "invalid_expiration"
    | "expired"
    | "window_too_long";
  expiresAtIso: string | null;
}

export function evaluateTempIngressDiagnosticGate(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): TempIngressDiagnosticGateResult {
  if (env.ENABLE_TEMP_INGRESS_DIAGNOSTIC !== "true") {
    return { active: false, reason: "disabled", expiresAtIso: null };
  }

  if (resolveInquiryEnvironment() !== "production") {
    return { active: false, reason: "non_production_environment", expiresAtIso: null };
  }

  const rawExpires = env.TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT?.trim() ?? "";
  if (!rawExpires) {
    return { active: false, reason: "missing_expiration", expiresAtIso: null };
  }

  if (!STRICT_UTC_ISO_RE.test(rawExpires)) {
    return { active: false, reason: "invalid_expiration", expiresAtIso: null };
  }

  const expiresMs = Date.parse(rawExpires);
  if (!Number.isFinite(expiresMs)) {
    return { active: false, reason: "invalid_expiration", expiresAtIso: null };
  }

  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return { active: false, reason: "expired", expiresAtIso: null };
  }

  if (remainingMs > TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS) {
    return { active: false, reason: "window_too_long", expiresAtIso: null };
  }

  return {
    active: true,
    reason: "active",
    expiresAtIso: new Date(expiresMs).toISOString(),
  };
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
}

export function registerTempIngressDiagnostic(
  app: Express,
  opts: TempIngressDiagnosticOptions = {},
) {
  const getEnv = opts.env ?? (() => process.env);
  const getNowMs = opts.nowMs ?? (() => Date.now());
  const ownerMw = opts.ownerMiddleware ?? requirePlatformOwner;
  const recentMw = opts.recentSignInMiddleware ?? requireRecentSignIn;

  const gateMiddleware: RequestHandler = (_req, res, next) => {
    applyAntiCacheHeaders(res);
    const gate = evaluateTempIngressDiagnosticGate(getEnv(), getNowMs());
    if (!gate.active) {
      return res.status(404).json({ message: "Not found." });
    }
    res.locals.tempIngressDiagnosticExpiresAt = gate.expiresAtIso;
    next();
  };

  app.get(
    TEMP_INGRESS_DIAGNOSTIC_PATH,
    gateMiddleware,
    ownerMw,
    recentMw,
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
        diagnosticExpiresAt: res.locals.tempIngressDiagnosticExpiresAt ?? null,
      });
    },
  );
}
