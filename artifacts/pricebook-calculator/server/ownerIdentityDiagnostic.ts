import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { clerkClient, getAuth } from "@clerk/express";
import type { Express, Request, Response } from "express";
import {
  AmbiguousExternalIdentityError,
  extractVerifiedGoogleProviderId,
  type ClerkExternalAccountLike,
} from "./clerkAuth";
import { CLERK_PROXY_PATH, getClerkProxyHost } from "./middlewares/clerkProxyMiddleware";

export const OWNER_IDENTITY_DIAGNOSTIC_PATH = "/api/internal/owner-identity-diagnostic";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const CLERK_USER_ID_RE = /^user_[A-Za-z0-9]+$/;
const MIN_RECOVERY_CODE_LENGTH = 32;
const MAX_TRACKED_NONCES = 256;

export interface DiagnosticClerkUserLike {
  id: string;
  primaryEmailAddress?: {
    emailAddress?: string | null;
    verification?: { status?: string | null } | null;
  } | null;
  externalAccounts?: readonly ClerkExternalAccountLike[] | null;
}

export interface DiagnosticAuthLike {
  userId?: string | null;
  sessionId?: string | null;
  sessionClaims?: { iss?: string | null } | null;
}

export interface OwnerIdentityDiagnosticDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  getAuthFn?: (req: Request) => DiagnosticAuthLike;
  fetchClerkUserFn?: (userId: string) => Promise<DiagnosticClerkUserLike>;
}

export interface OwnerIdentityReceiptPayload {
  operationId: string;
  environment: "production";
  expectedClerkId: string;
  expectedGoogleSubSha256: string;
  expectedClerkIdentityMatch: true;
  verifiedGoogleProvider: true;
  googleSubjectMatch: true;
  verifiedEmailMatch: true;
  verifiedAt: string;
  receiptExpiresAt: string;
  authContextHash: string;
}

export interface OwnerIdentityVerificationResponse {
  operationId: string;
  environment: "production";
  expectedClerkId: string;
  expectedGoogleSubSha256: string;
  expectedClerkIdentityMatch: true;
  verifiedGoogleProvider: true;
  googleSubjectMatch: true;
  verifiedEmailMatch: true;
  verifiedAt: string;
  authContextHash: string;
  replayProtectionScope: "process_local_best_effort";
  receipt: {
    algorithm: "HMAC-SHA256";
    expiresAt: string;
    signature: string;
    corroborationTag: string;
  };
}

interface ParsedDiagnosticConfig {
  expiresAtMs: number;
  authHashHex: string;
  expectedClerkId: string;
  expectedEmail: string;
  expectedGoogleSubSha256Hex: string;
  publishableKey: string;
  expectedIssuer?: string;
  allowedOrigin?: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Decodes the Clerk Frontend API host embedded in a live publishable key
 * (`pk_live_<base64(host$)>`) so JWT `iss` is verified against the exact
 * configured production Clerk application instance, not merely any HTTPS URL.
 */
export function decodeLiveClerkPublishableKeyHost(publishableKey: string): string | null {
  if (!publishableKey.startsWith("pk_live_")) return null;
  const encoded = publishableKey.slice("pk_live_".length);
  if (!encoded) return null;
  try {
    const decoded = Buffer.from(encoded, "base64").toString("utf8").replace(/\$+$/, "").trim().toLowerCase();
    if (!decoded || decoded.includes("/") || decoded.includes(" ") || !decoded.includes(".")) {
      return null;
    }
    if (decoded.endsWith(".clerk.accounts.dev")) return null;
    return decoded;
  } catch {
    return null;
  }
}

function normalizeIssuerUrl(rawUrl: string): { normalized: string; hostname: string; pathname: string } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    if (parsed.search || parsed.hash) return null;
    const hostname = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return {
      normalized: `${parsed.origin.toLowerCase()}${pathname}`,
      hostname,
      pathname,
    };
  } catch {
    return null;
  }
}

export function validateProductionClerkInstance(
  publishableKey: string,
  issuer: string | null | undefined,
  options: {
    explicitExpectedIssuer?: string;
    requestHost?: string;
  } = {},
): { valid: boolean; reason?: string } {
  const pkHost = decodeLiveClerkPublishableKeyHost(publishableKey);
  if (!pkHost) return { valid: false, reason: "invalid_publishable_key" };
  if (!issuer || typeof issuer !== "string") return { valid: false, reason: "missing_session_issuer" };

  const parsedIss = normalizeIssuerUrl(issuer);
  if (!parsedIss) return { valid: false, reason: "malformed_issuer_url" };
  if (parsedIss.hostname.endsWith(".clerk.accounts.dev")) {
    return { valid: false, reason: "dev_clerk_issuer_rejected" };
  }

  // Allowed production issuers for this exact live Clerk application instance:
  // 1. Direct Clerk Frontend API issuer: https://<pkHost> (e.g. https://clerk.pricebook-calc.com)
  // 2. Replit-managed Clerk Frontend API Proxy issuer: https://<requestHost>/api/__clerk
  //    ONLY when pkHost corresponds to this exact domain (clerk.<requestHost> or <requestHost>).
  const directIssuer = `https://${pkHost}`;
  const cleanRequestHost = (options.requestHost || "").trim().toLowerCase().replace(/:\d+$/, "");
  const pkMatchesRequestHost =
    Boolean(cleanRequestHost) &&
    (pkHost === `clerk.${cleanRequestHost}` || pkHost === cleanRequestHost);
  const managedProxyIssuer = pkMatchesRequestHost
    ? `https://${cleanRequestHost}${CLERK_PROXY_PATH}`
    : null;

  const matchesInstance =
    parsedIss.normalized === directIssuer ||
    (managedProxyIssuer !== null && parsedIss.normalized === managedProxyIssuer);

  if (!matchesInstance) {
    return { valid: false, reason: "issuer_instance_mismatch" };
  }

  if (options.explicitExpectedIssuer) {
    const parsedExpected = normalizeIssuerUrl(options.explicitExpectedIssuer);
    if (!parsedExpected) {
      return { valid: false, reason: "malformed_expected_issuer" };
    }
    if (parsedIss.normalized !== parsedExpected.normalized) {
      return { valid: false, reason: "expected_issuer_mismatch" };
    }
  }

  return { valid: true };
}

function isTrustedSameOriginPost(req: Request, explicitAllowedOrigin?: string): boolean {
  const originHeader = (req.get("origin") || "").trim();
  if (!originHeader) return false;

  const secFetchSite = (req.get("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") return false;

  const hostHeader = (req.get("x-forwarded-host")?.split(",")[0] || req.get("host") || "").trim().toLowerCase();
  if (!hostHeader) return false;

  try {
    const parsedOrigin = new URL(originHeader);
    if (parsedOrigin.host.toLowerCase() !== hostHeader) return false;
    if (explicitAllowedOrigin) {
      const parsedAllowed = new URL(explicitAllowedOrigin);
      if (parsedOrigin.origin.toLowerCase() !== parsedAllowed.origin.toLowerCase()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function computeAuthContextHash(authHashHex: string): string {
  return sha256Hex(`owner-diag-ctx:${authHashHex.toLowerCase()}`);
}

function signReceiptPayload(payload: OwnerIdentityReceiptPayload, authHashHex: string): string {
  return createHmac("sha256", authHashHex.toLowerCase())
    .update(JSON.stringify(payload))
    .digest("hex");
}

/**
 * Independent offline verifier for a production owner identity diagnostic receipt.
 * Uses only the single-purpose recovery authorization hash (`OWNER_IDENTITY_DIAGNOSTIC_AUTH_HASH`)
 * — never requires exposing `SESSION_SECRET` or any production application secret.
 */
export function verifyOwnerIdentityReceipt(
  response: Partial<OwnerIdentityVerificationResponse> | null | undefined,
  expected: {
    authHashHex: string;
    expectedClerkId: string;
    expectedGoogleSubSha256: string;
    nowMs?: number;
  },
): { valid: boolean; reason?: string } {
  if (!response || typeof response !== "object" || !response.receipt) {
    return { valid: false, reason: "missing_receipt" };
  }
  if (response.environment !== "production") {
    return { valid: false, reason: "invalid_environment" };
  }
  if (
    response.expectedClerkIdentityMatch !== true ||
    response.verifiedGoogleProvider !== true ||
    response.googleSubjectMatch !== true ||
    response.verifiedEmailMatch !== true
  ) {
    return { valid: false, reason: "incomplete_verification_flags" };
  }
  if (
    typeof response.operationId !== "string" ||
    !response.operationId.startsWith("oid-") ||
    typeof response.verifiedAt !== "string" ||
    typeof response.receipt.expiresAt !== "string" ||
    typeof response.receipt.signature !== "string" ||
    response.receipt.algorithm !== "HMAC-SHA256"
  ) {
    return { valid: false, reason: "malformed_receipt" };
  }
  if (!safeEqualUtf8(String(response.expectedClerkId || ""), expected.expectedClerkId)) {
    return { valid: false, reason: "clerk_identity_mismatch" };
  }
  if (
    !safeEqualUtf8(
      String(response.expectedGoogleSubSha256 || "").toLowerCase(),
      expected.expectedGoogleSubSha256.toLowerCase(),
    )
  ) {
    return { valid: false, reason: "google_subject_fingerprint_mismatch" };
  }
  const expectedAuthCtx = computeAuthContextHash(expected.authHashHex);
  if (!safeEqualUtf8(String(response.authContextHash || "").toLowerCase(), expectedAuthCtx)) {
    return { valid: false, reason: "auth_context_mismatch" };
  }

  const expiresAtMs = Date.parse(response.receipt.expiresAt);
  const nowMs = expected.nowMs ?? Date.now();
  if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
    return { valid: false, reason: "receipt_expired" };
  }

  const canonicalPayload: OwnerIdentityReceiptPayload = {
    operationId: response.operationId,
    environment: "production",
    expectedClerkId: expected.expectedClerkId,
    expectedGoogleSubSha256: expected.expectedGoogleSubSha256.toLowerCase(),
    expectedClerkIdentityMatch: true,
    verifiedGoogleProvider: true,
    googleSubjectMatch: true,
    verifiedEmailMatch: true,
    verifiedAt: response.verifiedAt,
    receiptExpiresAt: response.receipt.expiresAt,
    authContextHash: expectedAuthCtx,
  };

  const expectedSig = signReceiptPayload(canonicalPayload, expected.authHashHex);
  if (!safeEqualUtf8(response.receipt.signature.toLowerCase(), expectedSig)) {
    return { valid: false, reason: "invalid_signature" };
  }
  return { valid: true };
}

function parseDiagnosticConfig(env: NodeJS.ProcessEnv): ParsedDiagnosticConfig | null {
  if (env.NODE_ENV !== "production") return null;
  if (env.OWNER_IDENTITY_DIAGNOSTIC_ENABLED !== "true") return null;

  const expiresAtRaw = (env.OWNER_IDENTITY_DIAGNOSTIC_EXPIRES_AT || "").trim();
  const authHashHex = (env.OWNER_IDENTITY_DIAGNOSTIC_AUTH_HASH || "").trim().toLowerCase();
  const expectedClerkId = (env.OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_CLERK_ID || "").trim();
  const expectedEmail = (env.OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_EMAIL || "").trim().toLowerCase();
  const expectedGoogleSubSha256Hex = (
    env.OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_GOOGLE_SUB_SHA256 || ""
  )
    .trim()
    .toLowerCase();
  const publishableKey = (env.CLERK_PUBLISHABLE_KEY || "").trim();
  const expectedIssuer = (env.OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_ISSUER || "").trim() || undefined;
  const allowedOrigin = (env.OWNER_IDENTITY_DIAGNOSTIC_ALLOWED_ORIGIN || "").trim() || undefined;

  const expiresAtMs = Date.parse(expiresAtRaw);
  if (!expiresAtRaw || !Number.isFinite(expiresAtMs)) return null;
  if (!SHA256_HEX_RE.test(authHashHex)) return null;
  if (!CLERK_USER_ID_RE.test(expectedClerkId)) return null;
  if (!expectedEmail || !expectedEmail.includes("@")) return null;
  if (!SHA256_HEX_RE.test(expectedGoogleSubSha256Hex)) return null;

  return {
    expiresAtMs,
    authHashHex,
    expectedClerkId,
    expectedEmail,
    expectedGoogleSubSha256Hex,
    publishableKey,
    expectedIssuer,
    allowedOrigin,
  };
}

function renderDiagnosticFormHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <title>Production Owner Identity Verification</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
    .card{width:100%;max-width:540px;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:28px;box-shadow:0 20px 40px rgba(0,0,0,.35)}
    h1{font-size:20px;margin:0 0 8px;font-weight:600}
    p{font-size:14px;line-height:1.5;color:#cbd5e1;margin:0 0 18px}
    label{display:block;font-size:12px;font-weight:600;color:#93c5fd;margin-bottom:6px;text-transform:uppercase;letter-spacing:.06em}
    input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:14px}
    button{margin-top:14px;width:100%;padding:12px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
    button:disabled{opacity:.6;cursor:not-allowed}
    pre{margin-top:16px;padding:12px;border-radius:10px;background:#020617;border:1px solid #334155;color:#e2e8f0;font-size:12px;overflow:auto;white-space:pre-wrap;word-break:break-word}
  </style>
</head>
<body>
  <main class="card">
    <h1>Production Owner Identity Verification</h1>
    <p>Temporary read-only diagnostic. Uses your existing browser Clerk session without reading tokens or modifying any database records.</p>
    <form id="diag-form" autocomplete="off">
      <label for="recovery-code">Single-Purpose Recovery Authorization Code</label>
      <input id="recovery-code" type="password" required minlength="32" placeholder="Paste recovery authorization code" />
      <button id="submit-btn" type="submit">Verify Production Google Identity</button>
    </form>
    <pre id="output" hidden></pre>
  </main>
  <script>
    const form = document.getElementById("diag-form");
    const input = document.getElementById("recovery-code");
    const btn = document.getElementById("submit-btn");
    const out = document.getElementById("output");
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      btn.disabled = true;
      out.hidden = false;
      out.textContent = "Verifying...";
      try {
        const nonce = (crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(36).slice(2);
        const res = await fetch(${JSON.stringify(OWNER_IDENTITY_DIAGNOSTIC_PATH)}, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "X-Owner-Recovery-Auth": input.value.trim(),
          },
          body: JSON.stringify({ nonce }),
        });
        const data = await res.json().catch(() => ({ status: res.status }));
        out.textContent = JSON.stringify({ httpStatus: res.status, ...data }, null, 2);
        input.value = "";
      } catch (e) {
        out.textContent = "Verification request failed.";
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

/**
 * Registers the temporary, disabled-by-default, production-only Platform Owner
 * identity verification diagnostic.
 *
 * Replay-protection note (honest scope): because this diagnostic performs zero
 * persistent database writes, its in-memory nonce / single-use auth-hash lock
 * is process-local (best-effort within a single Node.js process). It prevents
 * concurrent races and accidental replays within an instance, while global
 * safety rests on: (1) strictly read-only behavior, (2) short bounded expiry
 * + immediate env removal, and (3) atomic DB-level single-use preconditions
 * during the separately authorized reconciliation phase.
 */
export function registerOwnerIdentityDiagnostic(
  app: Express,
  deps: OwnerIdentityDiagnosticDeps = {},
) {
  const getEnv = () => deps.env ?? process.env;
  const nowFn = deps.now ?? (() => Date.now());
  const getAuthFn = deps.getAuthFn ?? ((req: Request) => getAuth(req) as DiagnosticAuthLike);
  const fetchClerkUserFn =
    deps.fetchClerkUserFn ??
    ((userId: string) => clerkClient.users.getUser(userId) as Promise<DiagnosticClerkUserLike>);

  const usedNonces = new Set<string>();
  const inFlightAuthHashes = new Set<string>();
  const consumedAuthHashes = new Set<string>();

  function setSecurityHeaders(res: Response, includeHtmlCsp = false) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (includeHtmlCsp) {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
      );
    }
  }

  app.get(OWNER_IDENTITY_DIAGNOSTIC_PATH, (req, res) => {
    setSecurityHeaders(res, true);
    const cfg = parseDiagnosticConfig(getEnv());
    if (!cfg) {
      return res.status(404).json({ code: "diagnostic_disabled", message: "Not available." });
    }
    if (Object.keys(req.query || {}).length > 0) {
      return res.status(400).json({
        code: "query_parameters_forbidden",
        message: "Recovery parameters must never be supplied in URLs or query strings.",
      });
    }
    if (nowFn() > cfg.expiresAtMs) {
      return res.status(410).json({ code: "diagnostic_expired", message: "Diagnostic window has expired." });
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(renderDiagnosticFormHtml());
  });

  app.post(OWNER_IDENTITY_DIAGNOSTIC_PATH, async (req, res) => {
    setSecurityHeaders(res, false);
    const cfg = parseDiagnosticConfig(getEnv());
    if (!cfg) {
      return res.status(404).json({ code: "diagnostic_disabled", message: "Not available." });
    }

    if (Object.keys(req.query || {}).length > 0) {
      return res.status(400).json({
        code: "query_parameters_forbidden",
        message: "Recovery parameters must never be supplied in URLs or query strings.",
      });
    }

    // Strict same-origin / trusted-origin CSRF check
    if (!isTrustedSameOriginPost(req, cfg.allowedOrigin)) {
      return res.status(403).json({
        code: "untrusted_origin",
        message: "Same-origin production request required.",
      });
    }

    const nowMs = nowFn();
    if (nowMs > cfg.expiresAtMs) {
      return res.status(410).json({
        code: "diagnostic_expired",
        message: "Diagnostic activation window has expired.",
      });
    }

    // 1. Validate high-entropy single-purpose recovery authorization (header only)
    const suppliedAuth = (req.get("X-Owner-Recovery-Auth") || "").trim();
    if (suppliedAuth.length < MIN_RECOVERY_CODE_LENGTH) {
      return res.status(403).json({
        code: "recovery_authorization_invalid",
        message: "Valid recovery authorization is required.",
      });
    }
    const suppliedHashHex = sha256Hex(suppliedAuth);
    if (!safeEqualUtf8(suppliedHashHex, cfg.authHashHex)) {
      return res.status(403).json({
        code: "recovery_authorization_invalid",
        message: "Valid recovery authorization is required.",
      });
    }

    // 2. Process-local nonce + concurrent in-flight + single-use replay protection
    const nonce = typeof req.body?.nonce === "string" ? req.body.nonce.trim() : "";
    if (!nonce || nonce.length < 8 || nonce.length > 128) {
      return res.status(400).json({
        code: "nonce_required",
        message: "A unique request nonce is required.",
      });
    }
    if (
      consumedAuthHashes.has(cfg.authHashHex) ||
      inFlightAuthHashes.has(cfg.authHashHex) ||
      usedNonces.has(nonce)
    ) {
      return res.status(409).json({
        code: "diagnostic_replayed",
        message: "This recovery verification has already been used or is currently in progress.",
      });
    }

    // 3. Require legitimately authenticated production Clerk session
    const auth = getAuthFn(req);
    if (!auth?.userId) {
      return res.status(401).json({
        code: "authentication_required",
        message: "Sign in with your production Google account before running verification.",
      });
    }

    // 4. Verify exact production Clerk application instance (direct pk_live_ host OR exact Replit-managed proxy issuer)
    const requestHost = getClerkProxyHost(req);
    const clerkInstanceCheck = validateProductionClerkInstance(cfg.publishableKey, auth.sessionClaims?.iss, {
      explicitExpectedIssuer: cfg.expectedIssuer,
      requestHost,
    });
    if (!clerkInstanceCheck.valid) {
      console.warn(
        `[OwnerIdentityDiagnostic] REJECTED code=invalid_clerk_environment reason=${clerkInstanceCheck.reason ?? "unknown"} hasPkLive=${cfg.publishableKey.startsWith("pk_live_")} hasIssuer=${Boolean(auth.sessionClaims?.iss)}`,
      );
      return res.status(403).json({
        code: "invalid_clerk_environment",
        message: "Production Clerk environment and issuer verification failed.",
      });
    }

    // 5. Verify exact expected production Clerk User ID
    if (!safeEqualUtf8(auth.userId, cfg.expectedClerkId)) {
      return res.status(403).json({
        code: "clerk_identity_mismatch",
        expectedClerkIdentityMatch: false,
        message: "Authenticated Clerk identity does not match the expected owner account.",
      });
    }

    // Acquire synchronous process-local in-flight lock before async Clerk API call to serialize concurrent requests
    inFlightAuthHashes.add(cfg.authHashHex);
    try {
      let clerkUser: DiagnosticClerkUserLike;
      try {
        clerkUser = await fetchClerkUserFn(auth.userId);
      } catch {
        return res.status(502).json({
          code: "clerk_profile_unavailable",
          message: "Unable to retrieve authoritative Clerk user profile.",
        });
      }

      const primaryEmail = clerkUser.primaryEmailAddress;
      const verifiedEmailMatch = Boolean(
        primaryEmail &&
          primaryEmail.verification?.status === "verified" &&
          typeof primaryEmail.emailAddress === "string" &&
          safeEqualUtf8(primaryEmail.emailAddress.trim().toLowerCase(), cfg.expectedEmail),
      );
      if (!verifiedEmailMatch) {
        return res.status(403).json({
          code: "verified_email_mismatch",
          expectedClerkIdentityMatch: true,
          verifiedEmailMatch: false,
          message: "Verified primary email does not match expected owner identity.",
        });
      }

      let verifiedGoogleSub: string | null = null;
      try {
        verifiedGoogleSub = extractVerifiedGoogleProviderId(clerkUser.externalAccounts);
      } catch (err) {
        if (err instanceof AmbiguousExternalIdentityError) {
          return res.status(409).json({
            code: "ambiguous_google_identity",
            expectedClerkIdentityMatch: true,
            verifiedEmailMatch: true,
            verifiedGoogleProvider: false,
            message: err.message,
          });
        }
        throw err;
      }

      if (!verifiedGoogleSub) {
        return res.status(403).json({
          code: "verified_google_required",
          expectedClerkIdentityMatch: true,
          verifiedEmailMatch: true,
          verifiedGoogleProvider: false,
          googleSubjectMatch: false,
          message: "A verified Google external account is required.",
        });
      }

      const actualGoogleSubHash = sha256Hex(verifiedGoogleSub);
      if (!safeEqualUtf8(actualGoogleSubHash, cfg.expectedGoogleSubSha256Hex)) {
        return res.status(403).json({
          code: "google_subject_mismatch",
          expectedClerkIdentityMatch: true,
          verifiedEmailMatch: true,
          verifiedGoogleProvider: true,
          googleSubjectMatch: false,
          message: "Verified Google subject does not match the canonical owner identity.",
        });
      }

      if (usedNonces.size >= MAX_TRACKED_NONCES) {
        usedNonces.clear();
      }
      usedNonces.add(nonce);
      consumedAuthHashes.add(cfg.authHashHex);

      const operationId = `oid-${randomUUID()}`;
      const verifiedAt = new Date(nowMs).toISOString();
      const receiptExpiresAt = new Date(Math.min(cfg.expiresAtMs, nowMs + 15 * 60 * 1000)).toISOString();
      const authContextHash = computeAuthContextHash(cfg.authHashHex);

      const receiptPayload: OwnerIdentityReceiptPayload = {
        operationId,
        environment: "production",
        expectedClerkId: cfg.expectedClerkId,
        expectedGoogleSubSha256: cfg.expectedGoogleSubSha256Hex,
        expectedClerkIdentityMatch: true,
        verifiedGoogleProvider: true,
        googleSubjectMatch: true,
        verifiedEmailMatch: true,
        verifiedAt,
        receiptExpiresAt,
        authContextHash,
      };

      const signature = signReceiptPayload(receiptPayload, cfg.authHashHex);
      const runtimeSecret = (getEnv().SESSION_SECRET || "").trim();
      const runtimeCorroborationTag = runtimeSecret
        ? createHmac("sha256", runtimeSecret)
            .update(JSON.stringify(receiptPayload))
            .digest("hex")
            .slice(0, 16)
        : signature.slice(0, 16);

      // Authoritative production-runtime-only corroboration log (zero PII, zero secrets, zero raw Google sub).
      // Enables independent corroboration via Replit production deployment logs without exposing SESSION_SECRET.
      console.info(
        `[OwnerIdentityDiagnostic] VERIFIED operationId=${operationId} environment=production expectedClerkIdentityMatch=true verifiedGoogleProvider=true googleSubjectMatch=true verifiedEmailMatch=true verifiedAt=${verifiedAt} corroborationTag=${runtimeCorroborationTag}`,
      );

      const responseBody: OwnerIdentityVerificationResponse = {
        operationId,
        environment: "production",
        expectedClerkId: cfg.expectedClerkId,
        expectedGoogleSubSha256: cfg.expectedGoogleSubSha256Hex,
        expectedClerkIdentityMatch: true,
        verifiedGoogleProvider: true,
        googleSubjectMatch: true,
        verifiedEmailMatch: true,
        verifiedAt,
        authContextHash,
        replayProtectionScope: "process_local_best_effort",
        receipt: {
          algorithm: "HMAC-SHA256",
          expiresAt: receiptExpiresAt,
          signature,
          corroborationTag: runtimeCorroborationTag,
        },
      };

      return res.status(200).json(responseBody);
    } finally {
      inFlightAuthHashes.delete(cfg.authHashHex);
    }
  });
}
