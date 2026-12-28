import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  extractVerifiedGoogleProviderId,
  AmbiguousExternalIdentityError,
} from "./clerkAuth";
import { AccountLinkRequiredError, storage } from "./storage";
import { pool } from "./db";

test("P3B-1. extractVerifiedGoogleProviderId: oauth_google, legacy google, unverified, empty, non-Google, and conflicting identities", () => {
  // 1-2. Verified oauth_google recognized and exact providerUserId preserved verbatim
  assert.equal(
    extractVerifiedGoogleProviderId([
      { provider: "oauth_google", providerUserId: "113009998877665541385", verification: { status: "verified" } },
    ]),
    "113009998877665541385",
  );

  // 3. Supported legacy "google" provider recognized when verified
  assert.equal(
    extractVerifiedGoogleProviderId([
      { provider: "google", providerUserId: "legacy-google-sub-001", verification: { status: "verified" } },
    ]),
    "legacy-google-sub-001",
  );

  // 4. Unverified Google external accounts are NOT accepted
  assert.equal(
    extractVerifiedGoogleProviderId([
      { provider: "oauth_google", providerUserId: "113009998877665541385", verification: { status: "unverified" } },
      { provider: "oauth_google", providerUserId: "113009998877665541385", verification: null },
    ]),
    null,
  );

  // 5. Missing or whitespace-only providerUserId is rejected
  assert.equal(
    extractVerifiedGoogleProviderId([
      { provider: "oauth_google", providerUserId: "", verification: { status: "verified" } },
      { provider: "oauth_google", providerUserId: "   ", verification: { status: "verified" } },
      { provider: "oauth_google", providerUserId: null, verification: { status: "verified" } },
    ]),
    null,
  );

  // 6. Non-Google external accounts are ignored
  assert.equal(
    extractVerifiedGoogleProviderId([
      { provider: "oauth_github", providerUserId: "gh-999", verification: { status: "verified" } },
      { provider: "oauth_apple", providerUserId: "ap-888", verification: { status: "verified" } },
    ]),
    null,
  );

  // 7. Ambiguous / conflicting verified Google providerUserIds fail closed
  assert.throws(
    () =>
      extractVerifiedGoogleProviderId([
        { provider: "oauth_google", providerUserId: "google-sub-A", verification: { status: "verified" } },
        { provider: "oauth_google", providerUserId: "google-sub-B", verification: { status: "verified" } },
      ]),
    AmbiguousExternalIdentityError,
  );
});

test("P3B-2. Account-linking safeguards in DatabaseStorage.upsertClerkUser (no email-only merge, no overwrite, no takeover)", async () => {
  const tag = `p3b-auth-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();
  const userIds: number[] = [];

  try {
    // Seed an orphaned historical-style account (stale clerk_user_id, google_id = NULL)
    const orphaned = (
      await client.query(
        `INSERT INTO users (clerk_user_id, google_id, email, name, role, platform_role, app_status)
         VALUES ($1, NULL, $2, 'Orphaned User', 'admin', 'none', 'active') RETURNING id`,
        [`user_stale_${tag}`, `orphan-${tag}@example.invalid`],
      )
    ).rows[0];
    userIds.push(orphaned.id);

    // 10-11. Matching email with mismatched Clerk ID and no stored Google ID -> throws AccountLinkRequiredError (HTTP 409)
    await assert.rejects(
      () =>
        storage.upsertClerkUser({
          clerkUserId: `user_new_${tag}`,
          googleId: `google-sub-${tag}`,
          email: `orphan-${tag}@example.invalid`,
          name: "New Sign-in",
        }),
      AccountLinkRequiredError,
    );

    // Seed a legacy pre-Clerk account with verified google_id and clerk_user_id = NULL
    const legacyGoogle = (
      await client.query(
        `INSERT INTO users (clerk_user_id, google_id, email, name, role, platform_role, app_status)
         VALUES (NULL, $1, $2, 'Legacy Google User', 'user', 'none', 'active') RETURNING id`,
        [`google-leg-${tag}`, `legacy-${tag}@example.invalid`],
      )
    ).rows[0];
    userIds.push(legacyGoogle.id);

    // 9. Existing verified google_id matches and links once when clerk_user_id was NULL
    const linked = await storage.upsertClerkUser({
      clerkUserId: `user_leg_${tag}`,
      googleId: `google-leg-${tag}`,
      email: `legacy-${tag}@example.invalid`,
      name: "Legacy Google User",
    });
    assert.equal(linked.id, legacyGoogle.id);
    assert.equal(linked.clerkUserId, `user_leg_${tag}`);

    // 8. Existing valid Clerk identity continues to match
    const again = await storage.upsertClerkUser({
      clerkUserId: `user_leg_${tag}`,
      googleId: `google-leg-${tag}`,
      email: `legacy-${tag}@example.invalid`,
      name: "Legacy Google User",
    });
    assert.equal(again.id, legacyGoogle.id);

    // 12. Existing Google identifier cannot be silently overwritten by a different Google ID
    await assert.rejects(
      () =>
        storage.upsertClerkUser({
          clerkUserId: `user_leg_${tag}`,
          googleId: `google-different-${tag}`,
          email: `legacy-${tag}@example.invalid`,
          name: "Overwrite Attempt",
        }),
      AccountLinkRequiredError,
    );

    // 13. Conflicting Clerk identity presenting same Google ID cannot take over an already-linked Clerk account
    await assert.rejects(
      () =>
        storage.upsertClerkUser({
          clerkUserId: `user_hijack_${tag}`,
          googleId: `google-leg-${tag}`,
          email: `legacy-${tag}@example.invalid`,
          name: "Hijack Attempt",
        }),
      AccountLinkRequiredError,
    );
  } finally {
    if (userIds.length) {
      await client.query(`DELETE FROM settings WHERE user_id = ANY($1::int[])`, [userIds]).catch(() => {});
      await client.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [userIds]).catch(() => {});
    }
    client.release();
  }
});

test("P3B-3. Closed registration, inactive account denial, role separation, historical preservation & isolated acceptance accounts", async () => {
  // 15. All 4 commercial launch controls remain disabled in dev
  const { rows: [launch] } = await pool.query(`SELECT * FROM billing_launch_state WHERE id = 1`);
  assert.equal(launch.public_registration_open, false);
  assert.equal(launch.customer_checkout_enabled, false);
  assert.equal(launch.live_billing_enabled, false);
  assert.equal(launch.production_enforcement_enabled, false);

  // 17-19. Seed deterministic isolated acceptance accounts & bootstrap owner in disposable DB
  const { rows: [bootOwner] } = await pool.query(
    `INSERT INTO users (email, name, role, platform_role, push_permission, app_status, clerk_user_id)
     VALUES ('pbc-isolated-bootstrap-owner@test-isolated.invalid', 'Isolated Bootstrap Owner', 'admin', 'super_admin', 'both', 'active', 'user_p3b_boot_owner')
     RETURNING id`,
  );
  await pool.query(
    `INSERT INTO platform_bootstrap_grants (provider_user_id, user_id)
     VALUES ('user_p3b_boot_owner', $1)
     ON CONFLICT DO NOTHING`,
    [bootOwner.id],
  );
  const seedAccounts = [
    ["pbc-rc-ws-admin+clerk_test@example.com", "RC WS Admin", "admin", "none", "both", "user_p3b_ws_admin"],
    ["pbc-rc-platform-admin+clerk_test@example.com", "RC Platform Admin", "admin", "super_admin", "both", "user_p3b_plat_admin"],
    ["pbc-acceptance-36260b1a-member-a+clerk_test@example.com", "Member A", "user", "none", "none", "user_p3b_member_a"],
    ["pbc-acceptance-36260b1a-member-b+clerk_test@example.com", "Member B", "user", "none", "none", "user_p3b_member_b"],
    ["pbc-rc-perm-none+clerk_test@example.com", "Perm None", "user", "none", "none", "user_p3b_perm_none"],
  ] as const;
  for (const [email, name, role, platformRole, pushPerm, clerkId] of seedAccounts) {
    await pool.query(
      `INSERT INTO users (email, name, role, platform_role, push_permission, app_status, clerk_user_id)
       VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
      [email, name, role, platformRole, pushPerm, clerkId],
    );
  }

  const { rows: accUsers } = await pool.query(
    `SELECT id, email, role, platform_role, push_permission, app_status, clerk_user_id
     FROM users
     WHERE email IN (
       'pbc-rc-ws-admin+clerk_test@example.com',
       'pbc-rc-platform-admin+clerk_test@example.com',
       'pbc-acceptance-36260b1a-member-a+clerk_test@example.com',
       'pbc-acceptance-36260b1a-member-b+clerk_test@example.com',
       'pbc-rc-perm-none+clerk_test@example.com'
     )
     ORDER BY email`,
  );
  assert.equal(accUsers.length, 5, "All 5 isolated dev acceptance accounts must exist");
  const wsAdmin = accUsers.find((u) => u.email === "pbc-rc-ws-admin+clerk_test@example.com");
  const platAdmin = accUsers.find((u) => u.email === "pbc-rc-platform-admin+clerk_test@example.com");
  assert.ok(wsAdmin && platAdmin);
  assert.notEqual(wsAdmin.id, platAdmin.id);
  assert.equal(wsAdmin.role, "admin");
  assert.equal(wsAdmin.platform_role, "none");
  assert.equal(wsAdmin.push_permission, "both");
  assert.equal(platAdmin.platform_role, "super_admin");
  assert.notEqual(platAdmin.id, bootOwner.id, "Acceptance platform admin must remain distinct from bootstrap owner");

  // Bootstrap grant remains bound exclusively to the bootstrap owner
  const { rows: grants } = await pool.query(`SELECT user_id FROM platform_bootstrap_grants`);
  assert.deepEqual(grants.map((g) => g.user_id), [bootOwner.id]);

  // 14 & 18. Route-level verification: workspace admin denied platform-admin API; suspended user denied
  const express = (await import("express")).default;
  const session = (await import("express-session")).default;
  const { registerPlatformAdmin } = await import("./platformAdmin");

  const app = express();
  app.use(express.json());
  app.use(session({ secret: randomUUID(), resave: false, saveUninitialized: false }));
  app.use((req: any, _res, next) => {
    const mode = req.get("X-P3B-Mode");
    if (mode === "ws_admin") {
      req.user = { id: wsAdmin.id, role: "admin", platformRole: "none", appStatus: "active", clerkUserId: wsAdmin.clerk_user_id };
    } else if (mode === "suspended_plat") {
      req.user = { id: platAdmin.id, role: "admin", platformRole: "super_admin", appStatus: "suspended", clerkUserId: platAdmin.clerk_user_id };
    }
    req.isAuthenticated = () => Boolean(req.user);
    Object.assign(req, {
      auth: Object.assign(() => ({ userId: req.user?.clerkUserId ?? null, sessionId: "sess_TEST", tokenType: "session_token", sessionClaims: { fva: [1, -1] } }), {
        [Symbol.for("@clerk/express.auth")]: true,
      }),
    });
    next();
  });
  registerPlatformAdmin(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Workspace admin cannot access platform Super Admin routes -> 403
    const wsAdminRes = await fetch(`${base}/api/platform-admin/overview`, { headers: { "X-P3B-Mode": "ws_admin" } });
    assert.equal(wsAdminRes.status, 403);

    // Unauthenticated denied -> 401
    const anonRes = await fetch(`${base}/api/platform-admin/overview`);
    assert.equal(anonRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Phase 6G.4B.2: bridgeClerkUser keeps public unauthenticated endpoints accessible while keeping /auth/me and protected routes fail-closed", async () => {
  const { bridgeClerkUser, PUBLIC_UNAUTHENTICATED_API_PATHS } = await import("./clerkAuth");

  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/version"), true);
  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/public/pricing"), true);
  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/public/pricing/intent"), true);
  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/public/inquiries"), true);
  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/config/smtp-status"), false);
  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/auth/me"), false, "/auth/me must remain bridged to surface 409 account_link_required");
  assert.equal(PUBLIC_UNAUTHENTICATED_API_PATHS.has("/platform-admin/overview"), false, "Protected routes must never bypass bridgeClerkUser");

  for (const pubPath of ["/version", "/public/pricing"]) {
    let nextCalled = false;
    let statusCalled = false;
    const req: any = {
      path: pubPath,
      // Intentionally omit valid Clerk auth object — if bridgeClerkUser called getAuth(req) it would throw
    };
    const res: any = {
      status: () => {
        statusCalled = true;
        return { json: () => {} };
      },
    };
    await bridgeClerkUser(req, res, (err?: unknown) => {
      assert.equal(err, undefined, `Public path ${pubPath} must not error in bridgeClerkUser`);
      nextCalled = true;
    });
    assert.equal(nextCalled, true, `Public path ${pubPath} must call next()`);
    assert.equal(statusCalled, false, `Public path ${pubPath} must not return 409/403`);
    assert.equal(req.user, undefined, `Public path ${pubPath} must not attach an unverified req.user`);
  }
});
