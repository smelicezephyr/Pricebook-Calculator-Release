import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pool } from "./db";
import { storage, AccountLinkRequiredError } from "./storage";
import { attachWorkspace } from "./workspaceAuth";
import { requireSuperAdmin } from "./platformSecurity";
import { changePlatformRole } from "./platformRoleManagement";
import {
  enrollDevelopmentSuperAdmin,
  OwnerEnrollmentError,
} from "./devOwnerEnrollment";

test("P6E1-1. Atomic idempotent development owner enrollment, duplicate prevention, conflict fail-closed, unverified email & unexpected Google subject rejection", async () => {
  const tag = randomUUID().replace(/-/g, "").slice(0, 10);
  const clerkId = `user_P6E1${tag}`;
  const googleId = `google_p6e1_${tag}`;
  const email = `p6e1-owner-${tag}@example.invalid`;
  const issuer = "https://model-lionfish-9711.clerk.accounts.dev";
  const createdUserIds: number[] = [];

  try {
    // 1) Unverified email rejected
    await assert.rejects(
      () =>
        enrollDevelopmentSuperAdmin({
          expectedClerkUserId: clerkId,
          expectedEmail: email,
          expectedIssuer: issuer,
          authorizationReference: "Phase 6E.1 test",
          identity: {
            clerkUserId: clerkId,
            issuer,
            primaryEmail: email,
            emailVerified: false,
            externalAccounts: [{ provider: "oauth_google", providerUserId: googleId, verification: { status: "verified" } }],
          },
        }),
      (err: any) => err instanceof OwnerEnrollmentError && err.code === "unverified_email",
    );

    // 2) Unexpected Google subject rejected
    await assert.rejects(
      () =>
        enrollDevelopmentSuperAdmin({
          expectedClerkUserId: clerkId,
          expectedEmail: email,
          expectedIssuer: issuer,
          expectedGoogleId: googleId,
          authorizationReference: "Phase 6E.1 test",
          identity: {
            clerkUserId: clerkId,
            issuer,
            primaryEmail: email,
            emailVerified: true,
            externalAccounts: [{ provider: "oauth_google", providerUserId: `wrong_${tag}`, verification: { status: "verified" } }],
          },
        }),
      (err: any) => err instanceof OwnerEnrollmentError && err.code === "google_subject_mismatch",
    );

    // 3) Atomicity: if audit fails, user creation rolls back completely
    await assert.rejects(
      () =>
        enrollDevelopmentSuperAdmin({
          expectedClerkUserId: clerkId,
          expectedEmail: email,
          expectedIssuer: issuer,
          expectedGoogleId: googleId,
          authorizationReference: "Phase 6E.1 rollback test",
          identity: {
            clerkUserId: clerkId,
            issuer,
            primaryEmail: email,
            emailVerified: true,
            externalAccounts: [{ provider: "oauth_google", providerUserId: googleId, verification: { status: "verified" } }],
          },
          auditHookForTest: async () => {
            throw new Error("simulated_audit_failure");
          },
        }),
      /simulated_audit_failure/,
    );
    const afterRollback = await pool.query(`SELECT id FROM users WHERE clerk_user_id = $1`, [clerkId]);
    assert.equal(afterRollback.rows.length, 0, "Failed audit must roll back user insertion atomically");

    // 4) 5 concurrent enrollment calls create strictly 1 user and 1 audit entry
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        enrollDevelopmentSuperAdmin({
          expectedClerkUserId: clerkId,
          expectedEmail: email,
          expectedIssuer: issuer,
          expectedGoogleId: googleId,
          authorizationReference: "Phase 6E.1 concurrent enrollment test",
          identity: {
            clerkUserId: clerkId,
            issuer,
            primaryEmail: email,
            emailVerified: true,
            fullName: "Test Owner",
            externalAccounts: [{ provider: "oauth_google", providerUserId: googleId, verification: { status: "verified" } }],
          },
        }),
      ),
    );
    const enrolled = results.filter((r) => r.status === "enrolled");
    const already = results.filter((r) => r.status === "already_enrolled");
    assert.equal(enrolled.length, 1, "Exactly one call should perform the insert");
    assert.equal(already.length, 4, "Concurrent duplicate calls must be idempotent");
    const userId = enrolled[0].userId;
    createdUserIds.push(userId);
    assert.ok(enrolled[0].auditLogId && enrolled[0].auditLogId > 0, "Audit log record created atomically");

    // Verify exact Clerk subject resolves to newly enrolled user
    const loaded = await storage.getUserByClerkId(clerkId);
    assert.equal(loaded?.id, userId);
    assert.equal(loaded?.platformRole, "super_admin");
    assert.equal(loaded?.appStatus, "active");

    // Verify zero customer workspace memberships created
    const memberships = await pool.query(`SELECT 1 FROM workspace_memberships WHERE user_id = $1`, [userId]);
    const ownedWs = await pool.query(`SELECT 1 FROM workspaces WHERE owner_user_id = $1`, [userId]);
    assert.equal(memberships.rows.length, 0, "No customer workspace memberships created");
    assert.equal(ownedWs.rows.length, 0, "No customer workspaces owned");

    // 5) Different Clerk identity presenting the SAME email fails closed (AccountLinkRequiredError)
    await assert.rejects(
      () =>
        storage.upsertClerkUser({
          clerkUserId: `user_OTHER${tag}`,
          googleId: `google_other_${tag}`,
          email,
          name: "Imposter",
        }),
      AccountLinkRequiredError,
    );

    // 6) Conflicting attribute on existing Clerk ID fails closed instead of overwriting
    await assert.rejects(
      () =>
        enrollDevelopmentSuperAdmin({
          expectedClerkUserId: clerkId,
          expectedEmail: `different-${tag}@example.invalid`,
          expectedIssuer: issuer,
          authorizationReference: "Phase 6E.1 conflict test",
          identity: {
            clerkUserId: clerkId,
            issuer,
            primaryEmail: `different-${tag}@example.invalid`,
            emailVerified: true,
            externalAccounts: [{ provider: "oauth_google", providerUserId: googleId, verification: { status: "verified" } }],
          },
        }),
      (err: any) => err instanceof OwnerEnrollmentError && err.code === "conflicting_existing_record",
    );

    // 7) Production environment is hard-blocked
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      await assert.rejects(
        () =>
          enrollDevelopmentSuperAdmin({
            expectedClerkUserId: clerkId,
            expectedEmail: email,
            expectedIssuer: issuer,
            authorizationReference: "Phase 6E.1 prod test",
            identity: {
              clerkUserId: clerkId,
              issuer,
              primaryEmail: email,
              emailVerified: true,
              externalAccounts: [{ provider: "oauth_google", providerUserId: googleId, verification: { status: "verified" } }],
            },
          }),
        (err: any) => err instanceof OwnerEnrollmentError && err.code === "production_forbidden",
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  } finally {
    for (const id of createdUserIds) {
      await pool.query(`DELETE FROM platform_audit_logs WHERE target_user_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {});
    }
  }
});

test("P6E1-2. Workspace-less active Super Admin accesses platform admin, is denied customer operational routes, cannot exercise bootstrap-owner-exclusive role grants, and ordinary workspace-less user is denied platform admin", async () => {
  const tag = randomUUID().replace(/-/g, "").slice(0, 10);
  const superAdminClerkId = `user_SA${tag}`;
  const ordinaryClerkId = `user_ORD${tag}`;

  const { rows: [saUser] } = await pool.query(
    `INSERT INTO users (clerk_user_id, email, name, role, platform_role, app_status)
     VALUES ($1, $2, 'Workspace-less Super Admin', 'user', 'super_admin', 'active')
     RETURNING *`,
    [superAdminClerkId, `sa-${tag}@example.invalid`],
  );
  const { rows: [ordUser] } = await pool.query(
    `INSERT INTO users (clerk_user_id, email, name, role, platform_role, app_status)
     VALUES ($1, $2, 'Workspace-less Ordinary', 'user', 'none', 'active')
     RETURNING *`,
    [ordinaryClerkId, `ord-${tag}@example.invalid`],
  );

  const server = createServer();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const mode = req.header("x-test-actor");
    req.session = {};
    if (mode === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = {
        id: saUser.id,
        clerkUserId: saUser.clerk_user_id,
        email: saUser.email,
        name: saUser.name,
        role: "user",
        platformRole: "super_admin",
        appStatus: "active",
      };
    } else if (mode === "ordinary") {
      req.isAuthenticated = () => true;
      req.user = {
        id: ordUser.id,
        clerkUserId: ordUser.clerk_user_id,
        email: ordUser.email,
        name: ordUser.name,
        role: "user",
        platformRole: "none",
        appStatus: "active",
      };
    } else {
      req.isAuthenticated = () => false;
    }
    next();
  });
  app.use("/api", attachWorkspace);
  app.get("/api/platform-admin/ping", requireSuperAdmin, (req, res) => {
    res.json({ ok: true, workspaceAttached: Boolean(req.workspace) });
  });
  app.get("/api/customer/operational", (req, res) => {
    if (!req.isAuthenticated() || !req.user) return res.status(401).json({ message: "Not authenticated" });
    if (!req.workspace) return res.status(403).json({ message: "Workspace access is unavailable." });
    res.json({ ok: true, workspaceId: req.workspace.id });
  });
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // 1) Workspace-less Super Admin CAN access /api/platform-admin/* without a workspace
    const saAdminRes = await fetch(`${base}/api/platform-admin/ping`, { headers: { "x-test-actor": "super_admin" } });
    assert.equal(saAdminRes.status, 200);
    const saBody = await saAdminRes.json();
    assert.equal(saBody.ok, true);
    assert.equal(saBody.workspaceAttached, false, "Super Admin must not have an auto-created workspace");

    // 2) Workspace-less Super Admin CANNOT access ordinary customer operational endpoints
    const saCustRes = await fetch(`${base}/api/customer/operational`, { headers: { "x-test-actor": "super_admin" } });
    assert.equal(saCustRes.status, 403);

    // 3) Workspace-less ordinary user CANNOT access /api/platform-admin/*
    const ordAdminRes = await fetch(`${base}/api/platform-admin/ping`, { headers: { "x-test-actor": "ordinary" } });
    assert.equal(ordAdminRes.status, 403);

    // 4) Platform Owner-exclusive role management remains restricted to existing bootstrap owner (not the new delegated super_admin)
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const roleResult = await changePlatformRole(
        client,
        saUser.id,
        ordUser.id,
        "super_admin",
        "Non-bootstrap admin attempting peer grant",
        async () => true,
      );
      await client.query("ROLLBACK");
      assert.ok("error" in roleResult && roleResult.status === 403, "Only sole bootstrap owner may grant peer super_admin");
    } finally {
      client.release();
    }

    // 5) Root routing in client/src/App.tsx redirects workspace-less Super Admin from '/' to '/platform-admin'
    const appTsx = readFileSync(path.resolve(process.cwd(), "client/src/App.tsx"), "utf8");
    assert.match(appTsx, /if \(!user\.workspace\)/);
    assert.match(appTsx, /isSuperAdmin[\s\S]*<Redirect to="\/platform-admin" \/>/);
    assert.match(appTsx, /link-open-platform-admin/);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await pool.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [[saUser.id, ordUser.id]]).catch(() => {});
  }
});
