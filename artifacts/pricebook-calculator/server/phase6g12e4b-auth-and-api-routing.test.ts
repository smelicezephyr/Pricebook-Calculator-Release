import test from "node:test";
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
  | "sdk_error"
  | "stale_user_with_null_auth";

interface TestFixtures {
  ownerUserId: number;
  ownerClerkId: string;
  memberUserId: number;
  memberClerkId: string;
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
  const memberClerkId = "user_phase6g12e4b_member";

  const { rows: [owner] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, platform_role, app_status, role)
     VALUES ('owner@phase6g12e4b.invalid', 'Canonical Owner', $1, 'super_admin', 'active', 'admin')
     RETURNING id`,
    [ownerClerkId],
  );
  const { rows: [member] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, clerk_user_id, platform_role, app_status, role)
     VALUES ('member@phase6g12e4b.invalid', 'Regular Member', $1, 'none', 'active', 'user')
     RETURNING id`,
    [memberClerkId],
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
     VALUES ($1, $2, 'owner'), ($1, $3, 'member')`,
    [ws.id, owner.id, member.id],
  );

  return {
    ownerUserId: owner.id,
    ownerClerkId,
    memberUserId: member.id,
    memberClerkId,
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

    if (mode === "stale_user_with_null_auth") {
      // Simulate stale Passport-hydrated Clerk user left on req.user while Clerk reports null handshake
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
    }

    (req as any).auth = () => {
      authEvalCount += 1;
      if (mode === "null_handshake" || mode === "stale_user_with_null_auth") {
        return null;
      }
      if (mode === "sdk_error") {
        throw new Error("Simulated unexpected Clerk SDK failure");
      }
      if (mode === "owner_fresh") {
        return {
          tokenType: "session_token",
          userId: fixtures.ownerClerkId,
          sessionId: "sess_owner_fresh",
          sessionClaims: { auth_time: nowSec - 30, fva: [0, 0] },
        };
      }
      if (mode === "owner_stale") {
        return {
          tokenType: "session_token",
          userId: fixtures.ownerClerkId,
          sessionId: "sess_owner_stale",
          sessionClaims: { auth_time: nowSec - 3600, fva: [60, 60] },
        };
      }
      if (mode === "member_fresh") {
        return {
          tokenType: "session_token",
          userId: fixtures.memberClerkId,
          sessionId: "sess_member_fresh",
          sessionClaims: { auth_time: nowSec - 30, fva: [0, 0] },
        };
      }
      return { tokenType: "session_token", userId: null, sessionId: null, sessionClaims: null };
    };
    next();
  });

  // ACTUAL application middleware sequence from server/index.ts:
  app.use("/api", bridgeClerkUser);
  app.use("/api", refreshPlatformIdentity);
  registerSalesInquiries(app);
  registerPromotionalCampaignRoutes(app);

  // Public pricing endpoint mirror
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

test("Phase 6G.12E.4B: Production-representative Clerk null-auth handling, fail-closed authz, fresh-auth, explicit /api 404 JSON, and SPA fallback (production_static & development_vite)", async () => {
  const fixtures = await seedFixtures();

  for (const fallbackMode of ["production_static", "development_vite"] as const) {
    const srv = createProductionRepresentativeApp(fixtures, fallbackMode);
    const base = await srv.listen();

    try {
      // 1. Null Clerk auth state (handshake) MUST NOT return HTTP 500 -> returns clean 401 JSON
      const nullWaitlist = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "null_handshake" },
      });
      assert.equal(nullWaitlist.status, 401, `[${fallbackMode}] Null Clerk auth must return 401, never 500`);
      assert.match(nullWaitlist.headers.get("content-type") ?? "", /application\/json/);

      const nullRetired = await fetch(`${base}/api/platform-admin/diagnostics/ingress-topology`, {
        headers: { "x-mock-clerk-mode": "null_handshake" },
      });
      assert.equal(nullRetired.status, 401);

      // 2. Stale Clerk-backed req.user + null Clerk auth state MUST fail closed (clears req.user -> 401)
      const staleUserRes = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "stale_user_with_null_auth" },
      });
      assert.equal(staleUserRes.status, 401, "Stale req.user must never grant access when Clerk auth is null");

      // 3. Unexpected SDK error is NOT silently swallowed (propagates to global error handler -> 500)
      const sdkErrRes = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "sdk_error" },
      });
      assert.equal(sdkErrRes.status, 500, "Unexpected Clerk SDK errors must not be silently swallowed");

      // 4. Valid authenticated Platform Owner session works AND req.auth() is evaluated at most ONCE per request!
      srv.resetAuthEvalCount();
      const ownerAvail = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "owner_fresh" },
      });
      assert.equal(ownerAvail.status, 200);
      const availJson = await ownerAvail.json();
      assert.equal(availJson.availability.publicWaitlistOpen, false);
      assert.equal(availJson.canManageWaitlistAvailability, true);
      assert.equal(srv.getAuthEvalCount(), 1, "getSafeClerkAuth must memoize req.auth() per request");

      // 5. Non-owner authenticated user receives HTTP 403 on owner-only routes
      const memberAvail = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        headers: { "x-mock-clerk-mode": "member_fresh" },
      });
      assert.equal(memberAvail.status, 403);

      // 6. Fresh-authentication requirement enforced: stale auth_time -> 403 reauthentication_required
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

      // 7. Authenticated Platform Owner hitting retired diagnostic route returns HTTP 404 JSON (NEVER 200 SPA HTML or 500!)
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

      // 8. Other unmatched authenticated API routes return HTTP 404 JSON (never SPA HTML)
      const unknownApi = await fetch(`${base}/api/does-not-exist`, {
        headers: { "x-mock-clerk-mode": "member_fresh" },
      });
      assert.equal(unknownApi.status, 404);
      assert.equal(unknownApi.headers.get("cache-control"), "no-store");
      assert.deepEqual(await unknownApi.json(), {
        code: "not_found",
        message: "API endpoint not found.",
      });

      // 9. Unauthenticated protected unknown API route retains HTTP 401 JSON
      const unauthUnknown = await fetch(`${base}/api/does-not-exist`, {
        headers: { "x-mock-clerk-mode": "signed_out" },
      });
      assert.equal(unauthUnknown.status, 401);

      // 10. Valid frontend SPA navigation continues returning HTTP 200 HTML
      for (const spaPath of ["/", "/pricing", "/platform-admin"]) {
        const spaRes = await fetch(`${base}${spaPath}`);
        assert.equal(spaRes.status, 200);
        const html = await spaRes.text();
        assert.ok(html.includes(`SPA:${fallbackMode}`), `SPA path ${spaPath} must render HTML`);
      }

      // 11. Public pricing & public inquiry routes remain fully functional
      const pubPricing = await fetch(`${base}/api/public/pricing`);
      assert.equal(pubPricing.status, 200);
      const closedWaitlistPost = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
        body: JSON.stringify({
          inquiryType: "founding_customer",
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
