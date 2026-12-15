import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "./db";
import { extractVerifiedGoogleProviderId, type ClerkExternalAccountLike } from "./clerkAuth";
import { audit } from "./platformSecurity";

export interface VerifiedClerkIdentityInput {
  clerkUserId: string;
  issuer: string;
  primaryEmail: string | null | undefined;
  emailVerified: boolean;
  fullName?: string | null;
  avatarUrl?: string | null;
  externalAccounts: readonly ClerkExternalAccountLike[] | null | undefined;
}

export interface DevOwnerEnrollmentParams {
  expectedClerkUserId: string;
  expectedEmail: string;
  expectedIssuer: string;
  expectedGoogleId?: string;
  identity: VerifiedClerkIdentityInput;
  authorizationReference: string;
  dbPool?: Pick<Pool, "connect">;
  auditHookForTest?: (client: PoolClient, userId: number) => Promise<void>;
}

export interface DevOwnerEnrollmentResult {
  status: "enrolled" | "already_enrolled";
  userId: number;
  clerkUserId: string;
  googleId: string;
  email: string;
  platformRole: "super_admin";
  appStatus: "active";
  auditLogId: number | null;
  issuer: string;
}

export class OwnerEnrollmentError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "OwnerEnrollmentError";
  }
}

/**
 * Development-only, idempotent, atomic Platform Super Admin enrollment bound to
 * an explicitly verified immutable Clerk subject and verified Google OAuth subject.
 *
 * - Never runs in production.
 * - Never matches or merges existing users by email.
 * - Never creates customer workspace memberships, subscriptions, or onboarding rows.
 * - Never overwrites conflicting identity records.
 * - Creates the user record and `super_admin.owner_enrolled_dev` audit record in one transaction.
 */
export async function enrollDevelopmentSuperAdmin(
  params: DevOwnerEnrollmentParams,
): Promise<DevOwnerEnrollmentResult> {
  if (process.env.NODE_ENV === "production") {
    throw new OwnerEnrollmentError(
      "production_forbidden",
      "Development Platform Super Admin enrollment is forbidden in production.",
    );
  }

  const expectedEmail = params.expectedEmail.trim().toLowerCase();
  const actualEmail = (params.identity.primaryEmail ?? "").trim().toLowerCase();

  if (!params.expectedClerkUserId || !/^user_[A-Za-z0-9]+$/.test(params.expectedClerkUserId)) {
    throw new OwnerEnrollmentError("invalid_clerk_id", "Expected Clerk user ID is malformed.");
  }
  if (params.identity.clerkUserId !== params.expectedClerkUserId) {
    throw new OwnerEnrollmentError("clerk_id_mismatch", "Authenticated Clerk subject does not match the authorized owner subject.");
  }
  if (params.identity.issuer !== params.expectedIssuer) {
    throw new OwnerEnrollmentError("issuer_mismatch", "Clerk issuer does not match the expected development Clerk instance.");
  }
  if (!params.identity.emailVerified) {
    throw new OwnerEnrollmentError("unverified_email", "A verified primary email address is required for owner enrollment.");
  }
  if (actualEmail !== expectedEmail) {
    throw new OwnerEnrollmentError("email_mismatch", "Verified primary email does not match the designated owner email.");
  }

  const verifiedGoogleId = extractVerifiedGoogleProviderId(params.identity.externalAccounts);
  if (!verifiedGoogleId) {
    throw new OwnerEnrollmentError("missing_verified_google", "A single verified Google OAuth external identity is required.");
  }
  if (params.expectedGoogleId && verifiedGoogleId !== params.expectedGoogleId) {
    throw new OwnerEnrollmentError("google_subject_mismatch", "Verified Google subject does not match the expected immutable Google subject.");
  }

  const dbPool = params.dbPool ?? defaultPool;
  const client = await dbPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dev-owner-enroll:${params.expectedClerkUserId}`]);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dev-owner-enroll-google:${verifiedGoogleId}`]);

    const { rows: matches } = await client.query(
      `SELECT id, clerk_user_id, google_id, email, role, platform_role, app_status
       FROM users
       WHERE clerk_user_id = $1 OR google_id = $2
       ORDER BY id ASC
       FOR UPDATE`,
      [params.expectedClerkUserId, verifiedGoogleId],
    );

    if (matches.length > 1) {
      throw new OwnerEnrollmentError("identity_conflict", "Multiple existing user records conflict with the target Clerk/Google identity.");
    }

    if (matches.length === 1) {
      const existing = matches[0];
      const exactMatch =
        existing.clerk_user_id === params.expectedClerkUserId &&
        existing.google_id === verifiedGoogleId &&
        String(existing.email).trim().toLowerCase() === expectedEmail &&
        existing.platform_role === "super_admin" &&
        existing.app_status === "active";

      if (!exactMatch) {
        throw new OwnerEnrollmentError(
          "conflicting_existing_record",
          `Existing user #${existing.id} conflicts with the intended owner attributes; refusing to overwrite.`,
        );
      }

      await client.query("COMMIT");
      return {
        status: "already_enrolled",
        userId: Number(existing.id),
        clerkUserId: existing.clerk_user_id,
        googleId: existing.google_id,
        email: existing.email,
        platformRole: "super_admin",
        appStatus: "active",
        auditLogId: null,
        issuer: params.expectedIssuer,
      };
    }

    const displayName = (params.identity.fullName ?? "").trim() || expectedEmail;
    const { rows: [inserted] } = await client.query(
      `INSERT INTO users (clerk_user_id, google_id, email, name, avatar_url, role, platform_role, app_status)
       VALUES ($1, $2, $3, $4, $5, 'user', 'super_admin', 'active')
       RETURNING id, clerk_user_id, google_id, email, platform_role, app_status`,
      [
        params.expectedClerkUserId,
        verifiedGoogleId,
        expectedEmail,
        displayName,
        params.identity.avatarUrl ?? null,
      ],
    );

    const newUserId = Number(inserted.id);
    if (params.auditHookForTest) {
      await params.auditHookForTest(client, newUserId);
    }

    const executedAt = new Date().toISOString();
    await audit(
      client,
      null,
      "super_admin.owner_enrolled_dev",
      null,
      newUserId,
      params.authorizationReference,
      {
        verifiedClerkUserId: params.expectedClerkUserId,
        verifiedIssuer: params.expectedIssuer,
        newUserId,
        executedAt,
        environment: "development",
        authorizationReference: params.authorizationReference,
      },
      "success",
    );

    const { rows: [auditRow] } = await client.query(
      `SELECT id FROM platform_audit_logs
       WHERE action = 'super_admin.owner_enrolled_dev' AND target_user_id = $1
       ORDER BY id DESC LIMIT 1`,
      [newUserId],
    );

    await client.query("COMMIT");
    return {
      status: "enrolled",
      userId: newUserId,
      clerkUserId: inserted.clerk_user_id,
      googleId: inserted.google_id,
      email: inserted.email,
      platformRole: "super_admin",
      appStatus: "active",
      auditLogId: auditRow ? Number(auditRow.id) : null,
      issuer: params.expectedIssuer,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
