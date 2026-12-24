import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import assert from "node:assert/strict";
import express, { type NextFunction, type Request, type Response } from "express";
import { createServer } from "node:http";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { bridgeClerkUser, getSafeClerkAuth } from "./clerkAuth";
import { refreshPlatformIdentity } from "./platformSecurity";
import { attachWorkspace } from "./workspaceAuth";
import {
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
} from "./salesInquiries";
import { registerPromotionalCampaignRoutes } from "./promotionalCampaigns";
import { registerApiNotFoundHandler } from "./apiNotFound";

type MockClerkMode =
  | "null_handshake"
  | "signed_out"
  | "owner_fresh"
  | "owner_stale"
  | "member_fresh"
  | "suspended_clerk_user"
  | "sdk_error"
  | "stale_owner_with_null_auth"
  | "missing_auth_stale_owner"
  | "missing_auth_stale_super_admin"
  | "missing_auth_stale_workspace_member"
  | "pending_session_signed_out_shape"
  | "pending_session_raw_flag"
  | "undefined_token_type"
  | "null_token_type"
  | "non_session_token_type"
  | "explicit_unauthenticated_with_userid"
  | "malformed_auth_object"
  | "mismatched_passport_owner_vs_clerk_member"
  | "legacy_non_clerk_passport_user";

interface TestFixtures {
  ownerUserId: number;
  ownerClerkId: string;
  superAdminUserId: number;
  superAdminClerkId: string;
  memberUserId: number;
  memberClerkId: string;
  suspendedUserId: number;
  suspendedClerkId: string;
  legacyUserId: number;
  workspaceId: number;
}

async function seedFixtures(): Promise<TestFixtures> {
  await initializeBillingFoundation();
  await resetInquiryRateLimitsForTests();
  await pool.query("DELETE FROM sales_inquiries");
  await pool.query("DELETE FROM platform_bootstrap_grants");
  await pool.query("DELETE FROM workspace_memberships");
  await pool.query("DELETE FROM workspaces");
  await pool.query("DELETE FROM users");
  await pool.query(
    `UPDATE billing_launch_state
        SET public_registration_open = false,
            public_waitlist_open = false,
            customer_checkout_enabled = false,
            live_billing_enabled = false,
            production_enforcement_enabled = false
      WHERE id = 1`,
  );

  const ownerClerkId = "user_phase6g12e4b_owner";
  const superAdminClerkId = "user_phase6g12e4b_superadmin";
  const memberClerkId = "user_phase6g12e4b_member";
  const suspendedClerkId = "user_phase6g12e4b_suspended";

  const { rows: [owner] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, platform_role, app_status, role)
     VALUES ('owner@phase6g12e4b.invalid', 'Canonical Owner', $1, 'super_admin', 'active', 'admin')
     RETURNING id`,
    [ownerClerkId],
  );
  const { rows: [superAdmin] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, platform_role, app_status, role)
     VALUES ('superadmin@phase6g12e4b.invalid', 'Secondary Super Admin', $1, 'super_admin', 'active', 'admin')
     RETURNING id`,
    [superAdminClerkId],
  );
  const { rows: [member] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, platform_role, app_status, role)
     VALUES ('member@phase6g12e4b.invalid', 'Regular Member', $1, 'none', 'active', 'user')
     RETURNING id`,
    [memberClerkId],
  );
  const { rows: [suspended] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, platform_role, app_status, role)
     VALUES ('suspended@phase6g12e4b.invalid', 'Suspended User', $1, 'none', 'suspended', 'user')
     RETURNING id`,
    [suspendedClerkId],
  );
  const { rows: [legacy] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, google_id, platform_role, app_status, role)
     VALUES ('legacy@phase6g12e4b.invalid', 'Legacy Passport User', NULL, 'google_legacy_sub_123', 'none', 'active', 'user')
     RETURNING id`,
  );

  await pool.query(
    `INSERT INTO platform_bootstrap_grants (provider_user_id, user_id) VALUES ($1, $2)`,
    [ownerClerkId, owner.id],
  );
  const { rows: [ws] } = await pool.query<{ id: number }>(
    `INSERT INTO workspaces (name, status, owner_user_id) VALUES ('Phase 6G12E4B HVAC', 'active', $1) RETURNING id`,
    [owner.id],
  );
  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member')`,
    [ws.id, owner.id, superAdmin.id, member.id, suspended.id, legacy.id],
  );

  return {
    ownerUserId: owner.id,
    ownerClerkId,
    superAdminUserId: superAdmin.id,
    superAdminClerkId,
    memberUserId: member.id,
    memberClerkId,
    suspendedUserId: suspended.id,
    suspendedClerkId,
    legacyUserId: legacy.id,
    workspaceId: ws.id,
  };
}

function createProductionRepresentativeApp(
  fixtures: TestFixtures,
  fallbackMode: "production_static" | "development_vite",
) {
  const app = express();
  app.set("trust proxy", 1);
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json({ limit: "1mb" }));

  // Minimal session + Passport isAuthenticated() stub matching server/index.ts ordering
  app.use((req, _res, next) => {
    (req as any).session = { platformCsrf: "test-csrf-token" };
    (req as any).isAuthenticated = () => Boolean(req.user);
    next();
  });

  // Production-representative Clerk middleware stub (mirrors clerkMiddleware attaching req.auth)
  let authEvalCount = 0;
  app.use("/api", (req, _res, next) => {
    const mode = (req.headers["x-mock-clerk-mode"] as MockClerkMode | undefined) ?? "signed_out";
    const nowSec = Math.floor(Date.now() / 1000);

    // Pre-hydrate stale Passport-deserialized req.user where testing stale-session fail-closed behavior
    if (
      mode === "stale_owner_with_null_auth" ||
      mode === "missing_auth_stale_owner" ||
      mode === "mismatched_passport_owner_vs_clerk_member"
    ) {
      req.user = {
        id: fixtures.ownerUserId,
        clerkUserId: fixtures.ownerClerkId,
        platformRole: "super_admin",
        isPlatformOwner: true,
        appStatus: "active",
        email: "owner@phase6g12e4b.invalid",
        name: "Canonical Owner",
        role: "admin",
      } as any;
    } else if (mode === "missing_auth_stale_super_admin") {
      req.user = {
        id: fixtures.superAdminUserId,
        clerkUserId: fixtures.superAdminClerkId,
        platformRole: "super_admin",
        isPlatformOwner: false,
        appStatus: "active",
        email: "superadmin@phase6g12e4b.invalid",
        name: "Secondary Super Admin",
        role: "admin",
      } as any;
    } else if (mode === "missing_auth_stale_workspace_member") {
      req.user = {
        id: fixtures.memberUserId,
        clerkUserId: fixtures.memberClerkId,
        platformRole: "none",
        isPlatformOwner: false,
        appStatus: "active",
        email: "member@phase6g12e4b.invalid",
        name: "Regular Member",
        role: "user",
      } as any;
      req.workspace = { id: fixtures.workspaceId, name: "Stale Workspace", status: "active" } as any;
    } else if (mode === "legacy_non_clerk_passport_user") {
      req.user = {
        id: fixtures.legacyUserId,
        clerkUserId: null,
        googleId: "google_legacy_sub_123",
        platformRole: "none",
        appStatus: "active",
        email: "legacy@phase6g12e4b.invalid",
        name: "Legacy Passport User",
        role: "user",
      } as any;
    }

    // Intentionally omit req.auth completely for missing_auth_* scenarios!
    if (
      mode === "missing_auth_stale_owner" ||
      mode === "missing_auth_stale_super_admin" ||
      mode === "missing_auth_stale_workspace_member"
    ) {
      return next();
    }

    (req as any).auth = () => {
      authEvalCount += 1;
      switch (mode) {
        case "null_handshake":
        case "stale_owner_with_null_auth":
          return null;
        case "sdk_error":
          throw new Error("Simulated unexpected Clerk SDK failure");
        case "owner_fresh":
          return {
            tokenType: "session_token",
            isAuthenticated: true,
            sessionStatus: "active",
            userId: fixtures.ownerClerkId,
            sessionId: "sess_owner_fresh",
            sessionClaims: { auth_time: nowSec - 30, fva: [0, 0] },
          };
        case "owner_stale":
          return {
            tokenType: "session_token",
            isAuthenticated: true,
            sessionStatus: "active",
            userId: fixtures.ownerClerkId,
            sessionId: "sess_owner_stale",
            sessionClaims: { auth_time: nowSec - 3600, fva: [60, 60] },
          };
        case "member_fresh":
        case "mismatched_passport_owner_vs_clerk_member":
          return {
            tokenType: "session_token",
            isAuthenticated: true,
            sessionStatus: "active",
            userId: fixtures.memberClerkId,
            sessionId: "sess_member_fresh",
            sessionClaims: { auth_time: nowSec - 30, fva: [0, 0] },
          };
        case "suspended_clerk_user":
          return {
            tokenType: "session_token",
            isAuthenticated: true,
            sessionStatus: "active",
            userId: fixtures.suspendedClerkId,
            sessionId: "sess_suspended",
            sessionClaims: { auth_time: nowSec - 30, fva: [0, 0] },
          };
        case "pending_session_signed_out_shape":
          // Exact @clerk/backend signedOutAuthObject(void 0, "pending") shape
          return {
            tokenType: "session_token",
            isAuthenticated: false,
            sessionStatus: "pending",
            userId: null,
            sessionId: null,
            sessionClaims: null,
          };
        case "pending_session_raw_flag":
          // Defense-in-depth: even if a pending object carried userId + isAuthenticated:true
          return {
            tokenType: "session_token",
            isAuthenticated: true,
            sessionStatus: "pending",
            userId: fixtures.ownerClerkId,
            sessionId: "sess_pending_raw",
            sessionClaims: { auth_time: nowSec - 10 },
          };
        case "undefined_token_type":
          return {
            tokenType: undefined,
            isAuthenticated: true,
            userId: fixtures.ownerClerkId,
            sessionId: "sess_undef_type",
            sessionClaims: { auth_time: nowSec - 10 },
          };
        case "null_token_type":
          return {
            tokenType: null,
            isAuthenticated: true,
            userId: fixtures.ownerClerkId,
            sessionId: "sess_null_type",
            sessionClaims: { auth_time: nowSec - 10 },
          };
        case "non_session_token_type":
          return {
            tokenType: "api_key",
            isAuthenticated: true,
            userId: fixtures.ownerClerkId,
            sessionId: null,
            sessionClaims: null,
          };
        case "explicit_unauthenticated_with_userid":
          return {
            tokenType: "session_token",
            isAuthenticated: false,
            userId: fixtures.ownerClerkId,
            sessionId: "sess_fake",
            sessionClaims: { auth_time: nowSec - 10 },
          };
        case "malformed_auth_object":
          return "malformed-not-an-object";
        case "legacy_non_clerk_passport_user":
        case "signed_out":
        default:
          return {
            tokenType: "session_token",
            isAuthenticated: false,
            sessionStatus: null,
            userId: null,
            sessionId: null,
            sessionClaims: null,
          };
      }
    };
    next();
  });

  // ACTUAL application middleware sequence from server/index.ts:
  app.use("/api", bridgeClerkUser);
  app.use("/api", refreshPlatformIdentity);
  registerSalesInquiries(app);
  registerPromotionalCampaignRoutes(app);

  app.get("/api/public/pricing", (_req, res) => {
    res.json({ catalogVersion: "2026-12-commercial-v1", ok: true });
  });

  app.use("/api", attachWorkspace);
  app.use("/api", (req, res, next) => {
    const publicApiPaths = new Set([
      "/version",
      "/config/smtp-status",
      "/auth/me",
      "/public/pricing",
      "/public/pricing/intent",
      "/public/inquiries",
    ]);
    if (publicApiPaths.has(req.path) || req.path.startsWith("/__clerk")) return next();
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Not authenticated" });
    }
    if (req.user?.appStatus === "suspended") {
      return res.status(403).json({ message: "Application access has been suspended." });
    }
    if (!req.workspace) {
      return res.status(403).json({ message: "Workspace access is unavailable." });
    }
    next();
  });

  // Sample authenticated workspace API route
  app.get("/api/ping", (_req, res) => res.json({ pong: true }));

  // ACTUAL centralized /api 404 catch-all registered BEFORE error handler & SPA fallback
  registerApiNotFoundHandler(app);

  // ACTUAL global error handler from server/index.ts
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";
    if (res.headersSent) return next(err);
    return res.status(status).json({ message });
  });

  // SPA fallback mirroring server/static.ts (production) or server/vite.ts (development)
  app.use("/{*path}", (_req, res) => {
    res.status(200).type("html").send(`<!doctype html><html><body>SPA:${fallbackMode}</body></html>`);
  });

  const server = createServer(app);
  return {
    getAuthEvalCount: () => authEvalCount,
    resetAuthEvalCount: () => {
      authEvalCount = 0;
    },
    listen: () =>
      new Promise<string>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          resolve(`http://127.0.0.1:${port}`);
        });
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Phase 6G.12E.4B/4D: Production-representative Clerk fail-closed hardening, strict token validation, explicit /api 404 JSON, and SPA fallback (production_static & development_vite)", async () => {
  const fixtures = await seedFixtures();

  for (const fallbackMode of ["production_static", "development_vite"] as const) {
    const srv = createProductionRepresentativeApp(fixtures, fallbackMode);
    const base = await srv.listen();

    try {
      // 1. Missing req.auth with stale Clerk-backed Owner, Super Admin, and Workspace identities MUST fail closed -> 401!
      for (const [mode, path, label] of [
        ["missing_auth_stale_owner", "/api/platform-admin/waitlist/availability", "missing req.auth + stale Owner"],
        ["missing_auth_stale_super_admin", "/api/platform-admin/waitlist/availability", "missing req.auth + stale Super Admin"],
        ["missing_auth_stale_workspace_member", "/api/ping", "missing req.auth + stale Workspace Member"],
      ] as const) {
        const res = await fetch(`${base}${path}`, { headers: { "x-mock-clerk-mode": mode } });
        assert.equal(res.status, 401, `[${fallbackMode}] ${label} must fail closed with 401`);
        assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      }

      // 2. Null handshake, pending sessions, invalid/missing tokenType, isAuthenticated=false, and malformed auth objects -> 401 (never 500 or 200!)
      for (const mode of [
        "null_handshake",
        "stale_owner_with_null_auth",
        "pending_session_signed_out_shape",
        "pending_session_raw_flag",
        "undefined_token_type",
        "null_token_type",
        "non_session_token_type",
        "explicit_unauthenticated_with_userid",
        "malformed_auth_object",
      ] as const) {
        const res = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
          headers: { "x-mock-clerk-mode": mode },
        });
        assert.equal(res.status, 401, `[${fallbackMode}] mode=${mode} must return 401, never 500 or 200`);
        assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      }

      // 3. Unexpected SDK error is NOT silently swallowed -> propagates to global error handler (500)
      const sdkErrRes = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "sdk_error" },
      });
      assert.equal(sdkErrRes.status, 500, "Unexpected Clerk SDK errors must not be silently swallowed");

      // 4. Valid authenticated Platform Owner session works AND req.auth() is evaluated strictly ONCE per request!
      srv.resetAuthEvalCount();
      const ownerAvail = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "owner_fresh" },
      });
      assert.equal(ownerAvail.status, 200);
      const availJson = await ownerAvail.json();
      assert.equal(availJson.availability.publicWaitlistOpen, false);
      assert.equal(availJson.canManageWaitlistAvailability, true);
      assert.equal(srv.getAuthEvalCount(), 1, "getSafeClerkAuth must memoize req.auth() per request");

      // 5. Mismatched Passport Owner vs. Clerk Member: Clerk identity wins -> 403 on owner route (never grants stale owner access!)
      const mismatchRes = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "mismatched_passport_owner_vs_clerk_member" },
      });
      assert.equal(mismatchRes.status, 403);

      // 6. Non-owner authenticated user receives HTTP 403 on owner/admin routes, 200 on workspace routes
      assert.equal(
        (await fetch(`${base}/api/platform-admin/waitlist/availability`, { headers: { "x-mock-clerk-mode": "member_fresh" } })).status,
        403,
      );
      assert.equal(
        (await fetch(`${base}/api/ping`, { headers: { "x-mock-clerk-mode": "member_fresh" } })).status,
        200,
      );

      // 7. Legitimate non-Clerk Passport user (clerkUserId: null) still works on workspace routes without expanding admin permissions
      assert.equal(
        (await fetch(`${base}/api/ping`, { headers: { "x-mock-clerk-mode": "legacy_non_clerk_passport_user" } })).status,
        200,
      );
      assert.equal(
        (await fetch(`${base}/api/platform-admin/waitlist/availability`, { headers: { "x-mock-clerk-mode": "legacy_non_clerk_passport_user" } })).status,
        403,
      );

      // 8. Fresh-authentication & suspension controls remain enforced
      const staleMutate = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: base,
          "x-platform-csrf": "test-csrf-token",
          "x-mock-clerk-mode": "owner_stale",
        },
        body: JSON.stringify({
          publicWaitlistOpen: false,
          expectedEnvironment: "development",
          reason: "Testing stale auth_time rejection",
          confirmChange: true,
        }),
      });
      assert.equal(staleMutate.status, 403);
      assert.equal((await staleMutate.json()).code, "reauthentication_required");

      const suspendedRes = await fetch(`${base}/api/ping`, {
        headers: { "x-mock-clerk-mode": "suspended_clerk_user" },
      });
      assert.equal(suspendedRes.status, 403);

      // 9. Authenticated Platform Owner hitting retired diagnostic route returns HTTP 404 JSON (NEVER 200 SPA HTML or 500!)
      const retiredAuth = await fetch(`${base}/api/platform-admin/diagnostics/ingress-topology`, {
        headers: { "x-mock-clerk-mode": "owner_fresh" },
      });
      assert.equal(retiredAuth.status, 404);
      assert.equal(retiredAuth.headers.get("cache-control"), "no-store");
      assert.match(retiredAuth.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await retiredAuth.json(), {
        code: "not_found",
        message: "API endpoint not found.",
      });

      // 10. Other unmatched authenticated API routes return HTTP 404 JSON; unauthenticated retains 401 JSON
      const unknownApi = await fetch(`${base}/api/does-not-exist`, {
        headers: { "x-mock-clerk-mode": "member_fresh" },
      });
      assert.equal(unknownApi.status, 404);
      assert.equal(unknownApi.headers.get("cache-control"), "no-store");
      assert.deepEqual(await unknownApi.json(), {
        code: "not_found",
        message: "API endpoint not found.",
      });
      assert.equal(
        (await fetch(`${base}/api/does-not-exist`, { headers: { "x-mock-clerk-mode": "signed_out" } })).status,
        401,
      );

      // 11. Valid frontend SPA navigation continues returning HTTP 200 HTML
      for (const spaPath of ["/", "/pricing", "/platform-admin"]) {
        const spaRes = await fetch(`${base}${spaPath}`);
        assert.equal(spaRes.status, 200);
        const html = await spaRes.text();
        assert.ok(html.includes(`SPA:${fallbackMode}`), `SPA path ${spaPath} must render HTML`);
      }

      // 12. Public pricing & public inquiry routes remain fully functional
      assert.equal((await fetch(`${base}/api/public/pricing`)).status, 200);
      const closedWaitlistPost = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
        body: JSON.stringify({
          inquiryType: "founding_customer", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
          firstName: "Test",
          lastName: "User",
          businessEmail: "closed@example.invalid",
          companyName: "Closed Waitlist HVAC",
          tenantCountLabel: "1 location",
          interestedPlanId: "growth",
          preferredInterval: "annual",
          contactConsent: true,
          marketingConsent: false,
        }),
      });
      assert.equal(closedWaitlistPost.status, 403);
      assert.equal((await closedWaitlistPost.json()).code, "waitlist_closed");

      // Unit check: getSafeClerkAuth returns unavailable cleanly when req.auth is absent
      assert.equal(getSafeClerkAuth({} as any).status, "unavailable");
    } finally {
      await srv.close();
    }
  }
});

test.after(async () => {
  await pool.end();
});
