import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { clerkClient, getAuth } from "@clerk/express";
import type { Express, Request, Response } from "express";
import {
  AmbiguousExternalIdentityError,
  extractVerifiedGoogleProviderId,
  type ClerkExternalAccountLike,
} from "./clerkAuth";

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

interface ParsedDiagnosticConfig {
  expiresAtMs: number;
  authHashHex: string;
  expectedClerkId: string;
  expectedEmail: string;
  expectedGoogleSubSha256Hex: string;
  publishableKey: string;
  receiptSigningKey: string;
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

function parseDiagnosticConfig(env: NodeJS.ProcessEnv): ParsedDiagnosticConfig | null {
  // Strictly disabled by default and production-only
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

  const expiresAtMs = Date.parse(expiresAtRaw);
  if (!expiresAtRaw || !Number.isFinite(expiresAtMs)) return null;
  if (!SHA256_HEX_RE.test(authHashHex)) return null;
  if (!CLERK_USER_ID_RE.test(expectedClerkId)) return null;
  if (!expectedEmail || !expectedEmail.includes("@")) return null;
  if (!SHA256_HEX_RE.test(expectedGoogleSubSha256Hex)) return null;

  const receiptSigningKey = (env.SESSION_SECRET || authHashHex).trim();
  if (!receiptSigningKey) return null;

  return {
    expiresAtMs,
    authHashHex,
    expectedClerkId,
    expectedEmail,
    expectedGoogleSubSha256Hex,
    publishableKey,
    receiptSigningKey,
  };
}

function isProductionClerkIssuerValid(
  publishableKey: string,
  issuer: string | null | undefined,
): boolean {
  if (!publishableKey.startsWith("pk_live_")) return false;
  if (!issuer || typeof issuer !== "string") return false;
  try {
    const parsed = new URL(issuer);
    if (parsed.protocol !== "https:") return false;
    // Reject Clerk development/test issuers
    if (parsed.hostname.endsWith(".clerk.accounts.dev")) return false;
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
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
    .card{width:100%;max-width:520px;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:28px;box-shadow:0 20px 40px rgba(0,0,0,.35)}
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
 * identity verification diagnostic. Must be mounted AFTER clerkMiddleware and
 * BEFORE bridgeClerkUser so Clerk authentication is always enforced while
 * avoiding account_link_required on this single read-only verification route.
 * Never creates an application session, never modifies database records, and
 * never exposes raw Google subjects, tokens, or secrets.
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
  const consumedAuthHashes = new Set<string>();

  function setStrictNoStore(res: Response) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
  }

  // Minimal same-origin HTML helper form (only active when diagnostic is enabled & unexpired in production)
  app.get(OWNER_IDENTITY_DIAGNOSTIC_PATH, (req, res) => {
    setStrictNoStore(res);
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
    setStrictNoStore(res);
    const cfg = parseDiagnosticConfig(getEnv());
    if (!cfg) {
      return res.status(404).json({ code: "diagnostic_disabled", message: "Not available." });
    }

    // Never permit recovery credentials or parameters in URL query strings
    if (Object.keys(req.query || {}).length > 0) {
      return res.status(400).json({
        code: "query_parameters_forbidden",
        message: "Recovery parameters must never be supplied in URLs or query strings.",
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

    // 2. Enforce single-use replay protection (nonce + consumed authorization hash)
    const nonce = typeof req.body?.nonce === "string" ? req.body.nonce.trim() : "";
    if (!nonce || nonce.length < 8 || nonce.length > 128) {
      return res.status(400).json({
        code: "nonce_required",
        message: "A unique request nonce is required.",
      });
    }
    if (consumedAuthHashes.has(cfg.authHashHex) || usedNonces.has(nonce)) {
      return res.status(409).json({
        code: "diagnostic_replayed",
        message: "This recovery verification has already been used.",
      });
    }

    // 3. Require a legitimately authenticated production Clerk session
    const auth = getAuthFn(req);
    if (!auth?.userId) {
      return res.status(401).json({
        code: "authentication_required",
        message: "Sign in with your production Google account before running verification.",
      });
    }

    // 4. Verify production Clerk instance (pk_live_) and trusted HTTPS non-dev issuer
    if (!isProductionClerkIssuerValid(cfg.publishableKey, auth.sessionClaims?.iss)) {
      return res.status(403).json({
        code: "invalid_clerk_environment",
        message: "Production Clerk environment and issuer verification failed.",
      });
    }

    // 5. Verify exact expected production Clerk User ID
    const expectedClerkIdentityMatch = safeEqualUtf8(auth.userId, cfg.expectedClerkId);
    if (!expectedClerkIdentityMatch) {
      return res.status(403).json({
        code: "clerk_identity_mismatch",
        expectedClerkIdentityMatch: false,
        message: "Authenticated Clerk identity does not match the expected owner account.",
      });
    }

    // 6. Independently retrieve authoritative Clerk user profile server-side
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

    // 7. Compare SHA-256 of verified Google subject against expected canonical owner hash (never return raw subject)
    const actualGoogleSubHash = sha256Hex(verifiedGoogleSub);
    const googleSubjectMatch = safeEqualUtf8(actualGoogleSubHash, cfg.expectedGoogleSubSha256Hex);
    if (!googleSubjectMatch) {
      return res.status(403).json({
        code: "google_subject_mismatch",
        expectedClerkIdentityMatch: true,
        verifiedEmailMatch: true,
        verifiedGoogleProvider: true,
        googleSubjectMatch: false,
        message: "Verified Google subject does not match the canonical owner identity.",
      });
    }

    // Record replay protection on successful verification (bounded memory)
    if (usedNonces.size >= MAX_TRACKED_NONCES) {
      usedNonces.clear();
    }
    usedNonces.add(nonce);
    consumedAuthHashes.add(cfg.authHashHex);

    const operationId = `oid-${randomUUID()}`;
    const verifiedAt = new Date(nowMs).toISOString();
    const receiptExpiresAt = new Date(Math.min(cfg.expiresAtMs, nowMs + 15 * 60 * 1000)).toISOString();

    const receiptPayload = {
      operationId,
      environment: "production" as const,
      expectedClerkIdentityMatch: true,
      verifiedGoogleProvider: true,
      googleSubjectMatch: true,
      verifiedEmailMatch: true,
      verifiedAt,
      receiptExpiresAt,
    };

    const signature = createHmac("sha256", cfg.receiptSigningKey)
      .update(JSON.stringify(receiptPayload))
      .digest("hex");

    return res.status(200).json({
      operationId,
      environment: "production",
      expectedClerkIdentityMatch: true,
      verifiedGoogleProvider: true,
      googleSubjectMatch: true,
      verifiedEmailMatch: true,
      verifiedAt,
      receipt: {
        algorithm: "HMAC-SHA256",
        expiresAt: receiptExpiresAt,
        signature,
      },
    });
  });
}
