import { workspaceMembers, workspaceRoleSql } from "./workspaceMembers";
import { registerWorkspaceAdminActions } from "./workspaceAdminActions";
import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "http";
import passport from "passport";
import { storage } from "./storage";
import { pool } from "./db";
import { api } from "@shared/routes";
import { z } from "zod";
import { resolveServiceTitanDestination, ServiceTitanAPI } from "./servicetitan";
import { pushProgressEmitter } from "./pushProgress";
import { pushQueue, MAX_CONCURRENT_PUSHES } from "./pushQueue";
import { resolveUpdateConcurrency, type PersistedJobParams } from "./pushProcessor";
import { executePushRevert } from "./pushRevert";
import { cancelQueued, cancelRunning, claimReversal, createRetry, deleteRecord, describeHistory, heldOperations, releaseReversal } from "./pushHistorySafeguards";
import type { NewPushHistory } from "./storage";
import { tenants, type PushHistory, type Tenant } from "@shared/schema";
import { eq } from "drizzle-orm";
import { ACTIVE_PUSH_MESSAGE, auditRefusal, authorizeCreation, authorizeImage, type ApprovedTarget, changeConnection, prepareSubmission, queueAuthorizedPush, withoutSnapshot, type ExecutionRefusal } from "./pushAuthorization";
import { randomUUID } from "node:crypto";
import { issueCreationGrant, readCreationGrant } from "./creationGrant";
import {
  PRICING_FORMULA_VERSION,
  validateSystemPricingConfig,
  validateRepairPricingConfig,
  isPushPermissionAllowed,
  recalculateHistoricalQuote,
} from "@shared/pricing";
import {
  acquireExternalTenantReservation,
  verifyExternalTenantReservation,
  markExternalTenantReservationAmbiguous,
  releaseExternalTenantReservation,
} from "./externalTenantLock";
import { classifyError } from "./pushQueue";
import { getCachedTechRate, getStaleCachedTechRate, setCachedTechRate, clearCachedTechRate, TECH_RATE_CACHE_TTL_MS, MAX_STALE_TECH_RATE_AGE_MS } from "./techRateCache";
import {
  reserveManagedItemCapacity,
  confirmManagedItemCreation,
  markManagedItemActive,
  markManagedItemAmbiguous,
  releaseManagedItemReservations,
  getManagedItemUsage,
} from "./managedItemCapacity";
import {
  COMMERCIAL_CATALOG_VERSION,
  COMMERCIAL_PLAN_CATALOG,
  COMMERCIAL_FEATURE_COMPARISON,
  COMMERCIAL_PRICING_FAQS,
  GUIDED_ONBOARDING_POLICY,
  resolveOnboardingFeeEligibility,
  planIdSchema,
} from "@shared/billing";
import { registerWorkspaceRoutes } from "./workspaceRoutes";
import { encryptCredential } from "./credentialEncryption";
import { requireWorkspaceOwner } from "./workspaceAuth";

export function sanitizeSettingsResponse<T extends Record<string, any>>(settingsRow: T): Omit<T, "serviceTitanPassword" | "adminPin"> & { highestTechRate: string } {
  const { serviceTitanPassword: _pw, adminPin: _pin, ...rest } = settingsRow;
  return { ...rest, highestTechRate: "0.00" };
}

/** The categories a bulk push was asked for, without repeats; null unless every entry is a category ID. */
function parseCategorySelection(value: unknown): number[] | null {
  return Array.isArray(value) && value.length > 0 && value.length <= 10_000 && value.every((id) => Number.isSafeInteger(id) && id > 0)
    ? Array.from(new Set<number>(value))
    : null;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  
  // Recover expired worker leases safely on startup without cancelling valid pending jobs
  // or blindly replaying ambiguous external writes.
  try {
    const recovery = await pushQueue.recoverExpiredLeases();
    if (recovery.requeuedIds.length > 0 || recovery.failedAmbiguousIds.length > 0) {
      console.log(
        `[Startup] Recovered expired push leases: ${recovery.requeuedIds.length} re-queued, ${recovery.failedAmbiguousIds.length} marked failed/ambiguous`,
      );
    }
  } catch (err) {
    console.error("[Startup] Failed to recover expired push leases:", err);
  }
  
  const BUILD_ID = Date.now().toString();

  app.get("/api/version", (_req, res) => {
    res.json({ buildId: BUILD_ID });
  });

  // Health check endpoint for deployment
  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  registerWorkspaceRoutes(app);

  // ── Auth Middleware ────────────────────────────────────────────────────────

  function requireAuth(req: Request, res: Response, next: NextFunction) {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not authenticated" });
    next();
  }

  function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not authenticated" });
    if (req.user!.role !== "admin") return res.status(403).json({ message: "Admin access required" });
    next();
  }

  function requireUserOrAdmin(req: Request, res: Response, next: NextFunction) {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not authenticated" });
    const role = req.user!.role;
    if (role === "everyone") return res.status(403).json({ message: "Access not granted. Ask an admin to assign you to a tenant." });
    next();
  }

  // Reporting: admins and managers can view Dashboard / Activity Log / Team
  function requireReporting(req: Request, res: Response, next: NextFunction) {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not authenticated" });
    const role = req.user!.role;
    if (role !== "admin" && role !== "manager") return res.status(403).json({ message: "Reporting access required" });
    next();
  }

  async function canAccessTenant(req: Request, tenantId: number): Promise<boolean> {
    const role = req.user?.role;
    if (role !== "admin" && role !== "user" && role !== "manager" && role !== "everyone") return false;
    if (!req.workspace || !req.user) return false;
    const tenant = await storage.getTenant(tenantId);
    if (!tenant || tenant.workspaceId !== req.workspace.id) return false;
    if (role === "admin") return true;
    const assigned = await storage.getUserTenantIds(req.user.id, req.workspace.id);
    return assigned.includes(tenantId);
  }

  /** Identity for a new execution snapshot comes from the authenticated request, never from its body. */
  function submissionContext(req: Request, tenant: Tenant) {
    return {
      workspaceId: req.workspace!.id,
      userId: req.user!.id,
      tenant,
      subscriptionExemption: Boolean(req.entitlements?.administratorExempt),
    };
  }

  function allowedHistoryActions(req: Request) {
    const can = (action: "reprice" | "revert") => isPushPermissionAllowed(req.user?.role, req.user?.pushPermission, action);
    const rollback = req.entitlements?.administratorExempt || req.entitlements?.features?.controlledRollback !== false;
    return { admin: req.user?.role === "admin", reprice: can("reprice"), revert: can("revert") && rollback };
  }

  function hasAnyPushAccess(req: Request): boolean {
    const role = req.user?.role;
    if (role === "admin") return true;
    if (role !== "user" && role !== "manager") return false;
    const perm = req.user?.pushPermission;
    return perm === "both" || perm === "reprice_only" || perm === "add_new_only";
  }

  function requirePushAccess(req: Request, res: Response, next: NextFunction) {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not authenticated" });
    if (!hasAnyPushAccess(req)) {
      return res.status(403).json({ message: "You do not have ServiceTitan push permissions." });
    }
    next();
  }

  async function resolveTenantEffectiveTaxPercent(workspaceId: number, tenantId: number | null | undefined, fallbackSalesTaxPercent: string): Promise<number> {
    if (tenantId != null) {
      const tenant = await storage.getTenant(tenantId);
      if (tenant && tenant.workspaceId === workspaceId && tenant.locationId != null) {
        const loc = await storage.getLocation(tenant.locationId);
        if (loc && loc.workspaceId === workspaceId) {
          const locTax = parseFloat(loc.salesTaxPercent);
          if (Number.isFinite(locTax) && locTax >= 0) return locTax;
        }
      }
    }
    return parseFloat(fallbackSalesTaxPercent) || 0;
  }

  async function canAccessPayrollTenant(req: Request, tenantId: number): Promise<boolean> {
    if (!req.workspace || !req.user) return false;
    const tenant = await storage.getTenant(tenantId);
    if (!tenant || tenant.workspaceId !== req.workspace.id) return false;
    if (req.user.role === "admin") return true;
    return (await storage.getUserTenantIds(req.user.id, req.workspace.id)).includes(tenantId);
  }

  // Legacy administration is limited to members and tenants of this workspace.
  app.use("/api/admin", async (req, res, next) => {
    if (!req.workspace) return res.status(403).json({ message: "Workspace access required." });
    const targetUser = req.path.match(/^\/users\/(\d+)(?:\/|$)/);
    if (targetUser && !(await storage.getWorkspaceUserIds(req.workspace.id)).includes(Number(targetUser[1]))) {
      return res.status(404).json({ message: "Workspace member not found." });
    }
    if (req.path.includes("backfill")) return res.status(410).json({ message: "Legacy global backfills are not available in private workspaces." });
    next();
  });

  // ── Public Commercial Pricing & Server-Authoritative Plan Selection Intent ──
  // Accessible without authentication. Uses the authoritative COMMERCIAL_PLAN_CATALOG
  // and live read-only launch flags (never exposes credentials or activates Stripe Checkout).
  app.get("/api/public/pricing", async (_req, res) => {
    try {
      const [{ evaluateFoundingWaitlistAvailability }, { evaluatePublicFoundingCampaignStatus }, { evaluateInquiryChannel }] = await Promise.all([
        import("./salesInquiries"),
        import("./promotionalCampaigns"),
        import("./inquiryGovernance"),
      ]);
      const availability = await evaluateFoundingWaitlistAvailability();
      const campaign = await evaluatePublicFoundingCampaignStatus({
        publicWaitlistOpen: availability.publicWaitlistOpen,
        customerCheckoutEnabled: availability.otherCommercialFlags.customerCheckoutEnabled,
        foundingWaitlistOpen: availability.foundingWaitlistOpen,
      });
      const [enterprise, partner] = await Promise.all([
        evaluateInquiryChannel(availability.environment, "enterprise"),
        evaluateInquiryChannel(availability.environment, "consultant_partner"),
      ]);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        inquiries: {
          foundingOpen: availability.foundingWaitlistOpen,
          enterpriseOpen: enterprise.effectiveOpen,
          consultantPartnerOpen: partner.effectiveOpen,
        },
        catalogVersion: COMMERCIAL_CATALOG_VERSION,
        plans: COMMERCIAL_PLAN_CATALOG,
        featureComparison: COMMERCIAL_FEATURE_COMPARISON,
        guidedOnboarding: GUIDED_ONBOARDING_POLICY,
        faqs: COMMERCIAL_PRICING_FAQS,
        launch: {
          publicRegistrationOpen: availability.otherCommercialFlags.publicRegistrationOpen,
          publicWaitlistOpen: availability.publicWaitlistOpen,
          customerCheckoutEnabled: availability.otherCommercialFlags.customerCheckoutEnabled,
          liveBillingEnabled: availability.otherCommercialFlags.liveBillingEnabled,
          productionEnforcementEnabled: availability.otherCommercialFlags.productionEnforcementEnabled,
        },
        waitlist: {
          foundingOpen: availability.foundingWaitlistOpen,
        },
        campaign,
      });
    } catch (err: any) {
      res.status(500).json({ message: "Unable to load commercial pricing catalog." });
    }
  });

  // Validates a pricing selection strictly server-side (never trusts client-supplied amounts or Stripe price IDs).
  // When commercial launch controls are closed, blocks Checkout creation with an explicit availability notice.
  app.post("/api/public/pricing/intent", async (req, res) => {
    try {
      const schema = z.object({
        planId: planIdSchema,
        catalogVersion: z.string().min(1),
        interval: z.enum(["monthly", "annual"]),
        additionalTenants: z.number().int().min(0).max(500).default(0),
        includeOnboarding: z.boolean().default(false),
        onboardingFeeCents: z.number().int().min(0).max(150000).optional(),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          code: "invalid_pricing_selection",
          message: parsed.error.errors[0]?.message ?? "Invalid plan selection.",
        });
      }
      const { planId, catalogVersion, interval, additionalTenants, includeOnboarding, onboardingFeeCents } = parsed.data;
      if (catalogVersion !== COMMERCIAL_CATALOG_VERSION) {
        return res.status(409).json({
          code: "catalog_version_mismatch",
          message: `Pricing catalog version '${catalogVersion}' is outdated. Refresh to load '${COMMERCIAL_CATALOG_VERSION}'.`,
          currentCatalogVersion: COMMERCIAL_CATALOG_VERSION,
        });
      }
      if (!(planId in COMMERCIAL_PLAN_CATALOG)) {
        return res.status(400).json({
          code: "legacy_plan_not_self_serve",
          message: "Legacy plans are not available for new self-service subscriptions.",
        });
      }
      const spec = COMMERCIAL_PLAN_CATALOG[planId as keyof typeof COMMERCIAL_PLAN_CATALOG];
      if (spec.purchaseModel !== "self_service") {
        return res.status(409).json({
          code: "negotiated_plan_required",
          message:
            spec.purchaseModel === "negotiated"
              ? "Enterprise / PE subscriptions require a negotiated agreement. Contact our team to scope your multi-brand deployment."
              : "Consultant Partner enrollment is approval-based ($399/mo base + $75/mo per authorized client ServiceTitan tenant).",
        });
      }
      if (additionalTenants > 0 && planId !== "pro") {
        return res.status(400).json({
          code: "additional_tenants_not_supported",
          message: "Additional ServiceTitan tenant add-ons are available on Multi-Location / Pro subscriptions.",
        });
      }

      const baseCents = interval === "annual" ? spec.annualBaseCents : spec.monthlyBaseCents;
      const extraTenantRate = interval === "annual" ? spec.additionalTenantAnnualCents : spec.additionalTenantMonthlyCents;
      if (baseCents === null) {
        return res.status(400).json({ code: "interval_unavailable", message: `The ${interval} interval is not available for ${spec.label}.` });
      }
      const recurringTotalCents = baseCents + additionalTenants * (extraTenantRate ?? 0);
      const onboarding = resolveOnboardingFeeEligibility({
        planId,
        interval,
        includeOnboarding,
        configuredFeeCents: onboardingFeeCents,
      });
      if (!onboarding.eligible) {
        return res.status(400).json({ code: "invalid_onboarding_fee", message: onboarding.error ?? "Invalid onboarding selection." });
      }

      const { rows: [launch] } = await pool.query(
        `SELECT public_registration_open, customer_checkout_enabled FROM billing_launch_state WHERE id = 1`,
      );
      const checkoutOpen = Boolean(launch?.public_registration_open && launch?.customer_checkout_enabled);
      const resolvedSelection = {
        planId,
        catalogVersion: COMMERCIAL_CATALOG_VERSION,
        interval,
        includedTenants: spec.includedTenants,
        additionalTenants,
        totalTenants: spec.includedTenants + additionalTenants,
        recurringTotalCents,
        onboarding,
      };
      if (!checkoutOpen) {
        return res.status(403).json({
          code: "checkout_closed",
          message: "Public registration and self-service Checkout are currently closed during pre-launch validation. Existing workspace owners may sign in to view workspace billing.",
          resolvedSelection,
        });
      }

      return res.json({
        ready: true,
        resolvedSelection,
        nextPath: `/subscription?plan=${encodeURIComponent(planId)}&interval=${encodeURIComponent(interval)}&additionalTenants=${additionalTenants}&catalogVersion=${encodeURIComponent(COMMERCIAL_CATALOG_VERSION)}`,
      });
    } catch (err: any) {
      res.status(500).json({ message: "Unable to validate pricing selection." });
    }
  });

  // Administrator usage visibility for distinct managed ServiceTitan pricebook items
  app.get("/api/billing/managed-items/usage", requireAuth, async (req, res) => {
    try {
      if (!req.workspace) return res.status(403).json({ message: "Workspace access required." });
      const limit = req.entitlements?.administratorExempt ? null : (req.entitlements?.features?.pricebookItemLimit ?? null);
      const usage = await getManagedItemUsage(req.workspace.id, limit);
      res.json(usage);
    } catch (err: any) {
      res.status(500).json({ message: "Unable to retrieve managed pricebook item usage." });
    }
  });

  // ── Google OAuth ────────────────────────────────────────────────────────────

  const googleOAuthEnabled = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

  app.get("/auth/google", (req, res, next) => {
    if (!googleOAuthEnabled) {
      return res.redirect("/login?error=oauth_unavailable");
    }
    passport.authenticate("google", { scope: ["openid", "email", "profile"] })(req, res, next);
  });

  app.get(
    "/auth/google/callback",
    passport.authenticate("google", { failureRedirect: "/login?error=auth_failed" }),
    (_req, res) => { res.redirect("/"); }
  );

  app.post("/auth/logout", (req, res) => {
    req.logout((err) => {
      if (err) return res.status(500).json({ message: "Logout failed" });
      res.json({ success: true });
    });
  });

  // Current user
  app.get("/api/auth/me", (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not authenticated" });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ...req.user,
      entitlements: req.entitlements ?? null,
      workspaceRole: req.workspaceRole ?? null,
      workspace: req.workspace ? {
        id: req.workspace.id,
        name: req.workspace.name,
        status: req.workspace.status,
        onboardingStatus: req.workspace.onboardingStatus,
        onboardingStep: req.workspace.onboardingStep,
        tenantCount: req.workspace.tenantCount,
      } : null,
    });
  });

  // ── Admin: User management ──────────────────────────────────────────────────

  app.get("/api/admin/users", requireAdmin, async (req, res) => {
    const allUsers = await storage.listUsers();
    const {rows:members}=await pool.query("SELECT user_id,role,app_role,push_permission FROM workspace_memberships WHERE workspace_id=$1",[req.workspace!.id]);
    res.json(allUsers.filter(user=>members.some(m=>m.user_id===user.id)).map(user=>{
      const member=members.find(m=>m.user_id===user.id)!;
      return {...user,role:["owner","admin"].includes(member.role)?"admin":member.app_role??"user",
        pushPermission:["owner","admin"].includes(member.role)?"both":member.push_permission};
    }));
  });

  app.patch("/api/admin/users/:id/role", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid user ID" });
    const { role } = req.body;
    if (!["everyone", "user", "manager", "admin"].includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }
    const validRole = role as "everyone" | "user" | "manager" | "admin";
    const {rows:[membership]}=await pool.query("SELECT role,app_role,push_permission FROM workspace_memberships WHERE user_id=$1 AND workspace_id=$2",[id,req.workspace!.id]);
    if(!membership)return res.status(403).json({message:"User is not a member of the selected workspace."});
    if(membership.role==="owner"&&validRole!=="admin")return res.status(409).json({message:"Transfer workspace ownership before reducing its owner's administrative access."});
    // Default Manager push permission to 'both' when newly assigned as manager,
    // while preserving explicitly configured restrictions on existing managers.
    // 'everyone' has no push access.
    const nextPushPermission =
      validRole === "admin"
        ? "both"
        : validRole === "everyone"
          ? "none"
          : validRole === "manager" && membership.app_role !== "manager"
            ? "both"
            : (membership.push_permission ?? "none");
    await pool.query("UPDATE workspace_memberships SET role=$3,app_role=$4,push_permission=$5 WHERE user_id=$1 AND workspace_id=$2",
      [id,req.workspace!.id,membership.role==="owner"?"owner":validRole==="admin"?"admin":"member",validRole,nextPushPermission]);
    res.json({...await storage.getUserById(id),role:validRole,pushPermission:nextPushPermission});
  });

  app.patch("/api/admin/users/:id/push-permission", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid user ID" });
    const { pushPermission } = req.body;
    if (!["both", "reprice_only", "add_new_only", "none"].includes(pushPermission)) {
      return res.status(400).json({ message: "Invalid push permission" });
    }
    const validPermission = pushPermission as "both" | "reprice_only" | "add_new_only" | "none";
    const {rows:[membership]}=await pool.query("UPDATE workspace_memberships SET push_permission=$3 WHERE user_id=$1 AND workspace_id=$2 RETURNING role,app_role",
      [id,req.workspace!.id,validPermission]);
    if(!membership)return res.status(403).json({message:"User is not a member of the selected workspace."});
    res.json({...await storage.getUserById(id),role:["owner","admin"].includes(membership.role)?"admin":membership.app_role??"user",pushPermission:validPermission});
  });

  app.get("/api/admin/online-users", requireAdmin, async (req, res) => {
    const result = await pool.query<{ user_id: number }>(`
      SELECT DISTINCT (sess->'passport'->>'user')::int AS user_id
      FROM session
      WHERE expire > NOW()
        AND sess->>'passport' IS NOT NULL
    `);
    const memberIds = await storage.getWorkspaceUserIds(req.workspace!.id);
    res.json(result.rows.map((r: { user_id: number }) => r.user_id).filter((id: number) => memberIds.includes(id)));
  });

  registerWorkspaceAdminActions(app, requireAdmin);

  app.get("/api/admin/dashboard", requireReporting, async (req, res) => {
    try {
      const { startDate: rawStart, endDate: rawEnd, tz: rawTz } = req.query as { startDate?: string; endDate?: string; tz?: string };
      const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
      const startDate = rawStart && DATE_ONLY_RE.test(rawStart) ? rawStart : undefined;
      const endDate = rawEnd && DATE_ONLY_RE.test(rawEnd) ? rawEnd : undefined;
      // Validate IANA timezone cleanly via Intl; default to UTC if omitted or invalid.
      const reportTz = (() => {
        if (!rawTz || typeof rawTz !== "string" || rawTz.length > 64) return "UTC";
        try {
          Intl.DateTimeFormat(undefined, { timeZone: rawTz });
          return rawTz;
        } catch {
          return "UTC";
        }
      })();
      const requestedTenantId = req.query.tenantId ? Number(req.query.tenantId) : undefined;
      if (requestedTenantId !== undefined && !(await storage.getTenantIdsByWorkspace(req.workspace!.id)).includes(requestedTenantId)) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }

      // Managers are restricted to tenants they have access to
      let tenantFilterId: number | undefined = undefined;
      if (req.user!.role === "manager") {
        const allowedIds = await storage.getUserTenantIds(req.user!.id, req.workspace!.id);
        if (requestedTenantId !== undefined) {
          if (!allowedIds.includes(requestedTenantId)) {
            return res.status(403).json({ message: "You don't have access to this tenant" });
          }
          tenantFilterId = requestedTenantId;
        } else if (allowedIds.length > 0) {
          tenantFilterId = allowedIds[0];
        } else {
          tenantFilterId = -1; // no access to any tenant
        }
      } else if (requestedTenantId !== undefined) {
        tenantFilterId = requestedTenantId;
      }

      // Helper for DST-safe, inclusive calendar-day half-open bounds [start 00:00 in reportTz, (end + 1 day) 00:00 in reportTz)
      const pushDateRange = (col: string, params: string[], conds: string[], s?: string, e?: string, defaultSixMonths = false) => {
        if (s) {
          const pDate = params.push(s);
          const pTz = params.push(reportTz);
          conds.push(`${col} >= (($${pDate}::date)::timestamp AT TIME ZONE $${pTz})`);
        } else if (defaultSixMonths) {
          conds.push(`${col} >= NOW() - INTERVAL '6 months'`);
        }
        if (e) {
          const pDate = params.push(e);
          const pTz = params.push(reportTz);
          conds.push(`${col} < ((($${pDate}::date + 1))::timestamp AT TIME ZONE $${pTz})`);
        }
      };

      // Build date filter clauses
      const dateParams: string[] = [String(req.workspace!.id)];
      const dateConditions: string[] = ["workspace_id = $1", "status NOT IN ('pending','in_progress')"];
      pushDateRange("created_at", dateParams, dateConditions, startDate, endDate);
      if (tenantFilterId !== undefined) { dateConditions.push(`tenant_id = $${dateParams.push(String(tenantFilterId))}`); }
      const dateWhere = dateConditions.join(" AND ");

      // For tenant join, build separate param sets
      const tenantParams: string[] = [String(req.workspace!.id)];
      const tenantDateConds: string[] = ["ph.status NOT IN ('pending','in_progress')"];
      pushDateRange("ph.created_at", tenantParams, tenantDateConds, startDate, endDate);
      const tenantDateWhere = tenantDateConds.join(" AND ");
      // Quote date conditions for the tenant JOIN (appended to same tenantParams)
      const quoteTenantDateConds: string[] = [];
      pushDateRange("q.created_at", tenantParams, quoteTenantDateConds, startDate, endDate);
      const quoteTenantDateWhere = quoteTenantDateConds.length ? `AND ${quoteTenantDateConds.join(" AND ")}` : "";
      const tenantRowFilter = tenantFilterId !== undefined ? `WHERE t.workspace_id = $1 AND t.id = $${tenantParams.push(String(tenantFilterId))}` : "WHERE t.workspace_id = $1";

      // Monthly chart: use the date range if provided, else last 6 months
      const monthlyParams: string[] = [String(req.workspace!.id)];
      const monthlyConds: string[] = ["workspace_id = $1", "status NOT IN ('pending','in_progress')"];
      pushDateRange("created_at", monthlyParams, monthlyConds, startDate, endDate, true);
      if (tenantFilterId !== undefined) { monthlyConds.push(`tenant_id = $${monthlyParams.push(String(tenantFilterId))}`); }
      const monthlyWhere = monthlyConds.join(" AND ");

      // Monthly quotes (separate params)
      const monthlyQuoteParams: string[] = [String(req.workspace!.id)];
      const monthlyQuoteConds: string[] = ["workspace_id = $1"];
      pushDateRange("created_at", monthlyQuoteParams, monthlyQuoteConds, startDate, endDate, true);
      if (tenantFilterId !== undefined) { monthlyQuoteConds.push(`tenant_id = $${monthlyQuoteParams.push(String(tenantFilterId))}`); }
      const monthlyQuoteWhere = monthlyQuoteConds.join(" AND ");

      // Overall quote count params
      const quoteParams: string[] = [String(req.workspace!.id)];
      const quoteConds: string[] = ["workspace_id = $1"];
      pushDateRange("created_at", quoteParams, quoteConds, startDate, endDate);
      if (tenantFilterId !== undefined) { quoteConds.push(`tenant_id = $${quoteParams.push(String(tenantFilterId))}`); }
      const quoteWhere = quoteConds.length ? quoteConds.join(" AND ") : "TRUE";

      // Build login date conditions (login_events uses created_at), scoped to tenant's users when filtering
      const loginParams: string[] = [String(req.workspace!.id)];
      const loginConds: string[] = ["le.user_id IN (SELECT user_id FROM workspace_memberships WHERE workspace_id = $1)"];
      pushDateRange("le.created_at", loginParams, loginConds, startDate, endDate);
      if (tenantFilterId !== undefined) {
        loginConds.push(`le.user_id IN (SELECT user_id FROM user_tenant_access WHERE tenant_id = $${loginParams.push(String(tenantFilterId))})`);
      }
      const loginWhere = loginConds.length ? `WHERE ${loginConds.join(" AND ")}` : "";

      const [overallResult, tenantResult, monthlyResult, userResult, typeResult, loginCountResult, recentLoginsResult, quotesOverallResult, monthlyQuotesResult] = await Promise.all([
        pool.query(
          `SELECT
            COUNT(*) AS total_pushes,
            COUNT(*) FILTER (WHERE status = 'completed') AS completed,
            COUNT(*) FILTER (WHERE status = 'failed') AS failed,
            COALESCE(SUM(updated_count) FILTER (WHERE status IN ('completed','cancelled','reverted')), 0) AS total_updated,
            COUNT(DISTINCT tenant_id) AS active_tenants
          FROM push_history
          WHERE ${dateWhere}`,
          dateParams,
        ),
        pool.query(
          `SELECT
            t.id,
            t.name,
            COUNT(DISTINCT ph.id) AS total_pushes,
            COUNT(DISTINCT ph.id) FILTER (WHERE ph.status = 'completed') AS completed,
            COUNT(DISTINCT ph.id) FILTER (WHERE ph.status = 'failed') AS failed,
            COALESCE(SUM(ph.updated_count), 0) AS total_updated,
            MAX(ph.created_at) AS last_push,
            COUNT(DISTINCT q.id) AS total_quotes
          FROM tenants t
          LEFT JOIN push_history ph ON ph.tenant_id = t.id
            AND ${tenantDateWhere}
          LEFT JOIN quotes q ON q.tenant_id = t.id ${quoteTenantDateWhere}
          ${tenantRowFilter}
          GROUP BY t.id, t.name
          ORDER BY total_updated DESC`,
          tenantParams,
        ),
        pool.query(
          `SELECT
            TO_CHAR(DATE_TRUNC('month', created_at), 'Mon YY') AS month,
            DATE_TRUNC('month', created_at) AS month_date,
            COUNT(*) AS pushes,
            COALESCE(SUM(updated_count), 0) AS updated
          FROM push_history
          WHERE ${monthlyWhere}
          GROUP BY DATE_TRUNC('month', created_at)
          ORDER BY month_date ASC`,
          monthlyParams,
        ),
        workspaceMembers(req.workspace!.id, tenantFilterId).then((members) => ({
          rows: [{ active_users: members.filter((member) => member.role !== "everyone").length }],
        })),
        pool.query(
          `SELECT COALESCE(push_type, 'update') AS push_type, COUNT(*) AS cnt
           FROM push_history WHERE ${dateWhere}
           GROUP BY COALESCE(push_type, 'update')`,
          dateParams,
        ),
        pool.query(
          `SELECT COUNT(*) AS login_count FROM login_events le ${loginWhere}`,
          loginParams,
        ),
        pool.query(
          `SELECT le.id, le.user_name AS name, le.user_email AS email,
                  ${workspaceRoleSql("$1", "le.user_id")} AS role, le.created_at
           FROM login_events le
           ${loginWhere}
           ORDER BY le.created_at DESC LIMIT 30`,
          loginParams,
        ),
        pool.query(
          `SELECT COUNT(*) AS total_quotes FROM quotes WHERE ${quoteWhere}`,
          quoteParams,
        ),
        pool.query(
          `SELECT
            TO_CHAR(DATE_TRUNC('month', created_at), 'Mon YY') AS month,
            DATE_TRUNC('month', created_at) AS month_date,
            COUNT(*) AS quotes
          FROM quotes
          WHERE ${monthlyQuoteWhere}
          GROUP BY DATE_TRUNC('month', created_at)
          ORDER BY month_date ASC`,
          monthlyQuoteParams,
        ),
      ]);

      const o = overallResult.rows[0];
      const total = Number(o.completed) + Number(o.failed);

      const byType = { update: 0, newSystem: 0, newRepair: 0 };
      for (const row of typeResult.rows) {
        if (row.push_type === 'update')     byType.update     = Number(row.cnt);
        if (row.push_type === 'new_system') byType.newSystem  = Number(row.cnt);
        if (row.push_type === 'new_repair') byType.newRepair  = Number(row.cnt);
      }

      // Merge monthly push + quote data by month key
      const monthlyQuoteMap = new Map<string, number>();
      for (const r of monthlyQuotesResult.rows) {
        monthlyQuoteMap.set(r.month, Number(r.quotes));
      }
      // Also collect months that only have quotes (no pushes)
      const pushMonths = new Set(monthlyResult.rows.map((r: any) => r.month));
      const quoteOnlyRows = monthlyQuotesResult.rows.filter((r: any) => !pushMonths.has(r.month));

      const monthlyMerged = [
        ...monthlyResult.rows.map((r: any) => ({
          month: r.month,
          monthDate: r.month_date,
          pushes: Number(r.pushes),
          updated: Number(r.updated),
          quotes: monthlyQuoteMap.get(r.month) ?? 0,
        })),
        ...quoteOnlyRows.map((r: any) => ({
          month: r.month,
          monthDate: r.month_date,
          pushes: 0,
          updated: 0,
          quotes: Number(r.quotes),
        })),
      ].sort((a, b) => new Date(a.monthDate).getTime() - new Date(b.monthDate).getTime());

      res.json({
        totalPushes: Number(o.total_pushes),
        completedPushes: Number(o.completed),
        failedPushes: Number(o.failed),
        totalUpdated: Number(o.total_updated),
        successRate: total > 0 ? Math.round((Number(o.completed) / total) * 100) : null,
        activeTenants: Number(o.active_tenants),
        activeUsers: Number(userResult.rows[0].active_users),
        loginCount: Number(loginCountResult.rows[0].login_count),
        totalQuotes: Number(quotesOverallResult.rows[0].total_quotes),
        byType,
        recentLogins: recentLoginsResult.rows.map(r => ({
          id: Number(r.id),
          name: r.name,
          email: r.email,
          role: r.role,
          createdAt: r.created_at,
        })),
        byTenant: tenantResult.rows.map(r => ({
          id: Number(r.id),
          name: r.name,
          totalPushes: Number(r.total_pushes),
          completed: Number(r.completed),
          failed: Number(r.failed),
          totalUpdated: Number(r.total_updated),
          lastPush: r.last_push,
          totalQuotes: Number(r.total_quotes),
          successRate: (Number(r.completed) + Number(r.failed)) > 0
            ? Math.round((Number(r.completed) / (Number(r.completed) + Number(r.failed))) * 100)
            : null,
        })),
        monthly: monthlyMerged.map(r => ({
          month: r.month,
          pushes: r.pushes,
          updated: r.updated,
          quotes: r.quotes,
        })),
      });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/admin/history/logins", requireReporting, async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 500);
    const members = await storage.getWorkspaceUserIds(req.workspace!.id);
    const events = (await storage.listLoginEvents(limit)).filter((event) => event.userId !== null && members.includes(event.userId));

    const tenantId = req.query.tenantId ? Number(req.query.tenantId) : undefined;

    if (req.user!.role === "manager") {
      const allowedIds = await storage.getUserTenantIds(req.user!.id, req.workspace!.id);
      const targetTenantId = tenantId !== undefined ? tenantId : allowedIds[0];
      if (targetTenantId === undefined || !allowedIds.includes(targetTenantId)) {
        return res.json([]);
      }
      const teamUsers = await workspaceMembers(req.workspace!.id, targetTenantId);
      const teamUserIds = new Set(teamUsers.map(u => u.id));
      return res.json(events.filter(e => e.userId !== null && teamUserIds.has(e.userId)));
    }

    // Admin: apply tenant filter when one is selected
    if (tenantId !== undefined && !isNaN(tenantId)) {
      const teamUsers = await workspaceMembers(req.workspace!.id, tenantId);
      const teamUserIds = new Set(teamUsers.map(u => u.id));
      return res.json(events.filter(e => e.userId !== null && teamUserIds.has(e.userId)));
    }

    res.json(events);
  });

  // ── Reporting: read-only team view + tenant-scoped quotes ──────────────────

  app.get("/api/reporting/team", requireReporting, async (req, res) => {
    try {
      const tenantId = req.query.tenantId ? Number(req.query.tenantId) : undefined;
      if (tenantId === undefined || isNaN(tenantId)) {
        return res.status(400).json({ message: "tenantId is required" });
      }
      if (!(await canAccessTenant(req, tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      res.json(await workspaceMembers(req.workspace!.id, tenantId));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/reporting/quotes", requireReporting, async (req, res) => {
    try {
      const tenantId = req.query.tenantId ? Number(req.query.tenantId) : undefined;
      if (tenantId === undefined || isNaN(tenantId)) {
        return res.status(400).json({ message: "tenantId is required" });
      }
      if (!(await canAccessTenant(req, tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      const teamUsers = await workspaceMembers(req.workspace!.id, tenantId);
      const quotes = (await storage.getQuotes(req.workspace!.id)).filter((quote) => quote.tenantId === tenantId);
      const userMap = new Map(teamUsers.map(u => [u.id, u.name]));
      res.json(quotes.map(q => ({ ...q, userName: q.userId === null ? "Unknown" : userMap.get(q.userId) ?? "Unknown" })));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.delete("/api/admin/users/:id", requireAdmin, async (req, res) => {
    // Workspace administration must never delete an identity shared with other workspaces.
    res.status(410).json({code:"use_workspace_membership_removal",
      message:"Account deletion is not available from workspace administration. Use the Team page to remove only this workspace membership."});
  });

  // Backfill tenant_id on quotes that were saved without one.
  // Two-pass strategy:
  //   1. Single-tenant access: if the user is assigned to exactly one tenant, use it.
  //   2. Match email domain to a tenant name only when this admin-started backfill
  //      finds exactly one match. This does not grant tenant access.
  // Safe to run multiple times — only touches rows where tenant_id IS NULL.
  app.post("/api/admin/backfill-quote-tenants", requireAdmin, async (_req, res) => {
    try {
      // Fetch all null-tenant quotes with their author's email
      const { rows: nullQuotes } = await pool.query<{ id: number; user_id: number; email: string }>(`
        SELECT q.id, q.user_id, u.email
        FROM quotes q
        JOIN users u ON u.id = q.user_id
        WHERE q.tenant_id IS NULL
      `);

      if (nullQuotes.length === 0) return res.json({ fixed: 0 });

      // Fetch all tenants and all user→tenant assignments
      const allTenants = await storage.getTenants();
      const { rows: accessRows } = await pool.query<{ user_id: number; tenant_id: number; cnt: string }>(`
        SELECT user_id, tenant_id, COUNT(*) OVER (PARTITION BY user_id)::text AS cnt
        FROM user_tenant_access
      `);

      // Build maps for fast lookup
      const singleTenantMap = new Map<number, number>(); // user_id → tenant_id (only when cnt=1)
      for (const row of accessRows) {
        if (row.cnt === "1") singleTenantMap.set(row.user_id, row.tenant_id);
      }

      // Domain-match helper for this explicit historical quote backfill only.
      // Three-way match: substring contains OR shared prefix ≥6 chars.
      const commonPrefixLen = (a: string, b: string) => {
        let i = 0;
        while (i < a.length && i < b.length && a[i] === b[i]) i++;
        return i;
      };
      const domainMatchTenant = (email: string): number | null => {
        const domain = email.split("@")[1];
        if (!domain) return null;
        const domainRoot = domain.split(".")[0];
        const normalizedDomain = domainRoot.toLowerCase().replace(/[^a-z0-9]/g, "");
        const matches = allTenants.filter(t => {
          const normalizedName = t.name.toLowerCase().replace(/[^a-z0-9]/g, "");
          return (
            normalizedName.includes(normalizedDomain) ||
            normalizedDomain.includes(normalizedName) ||
            commonPrefixLen(normalizedDomain, normalizedName) >= 6
          );
        });
        return matches.length === 1 ? matches[0].id : null;
      };

      // Resolve a tenant for each null-tenant quote
      const updates: Array<{ id: number; tenantId: number }> = [];
      for (const q of nullQuotes) {
        const tenantId =
          singleTenantMap.get(q.user_id) ??   // pass 1: single-tenant access
          domainMatchTenant(q.email);           // pass 2: email domain match
        if (tenantId != null) updates.push({ id: q.id, tenantId });
      }

      if (updates.length === 0) return res.json({ fixed: 0 });

      // Batch-update using unnest
      const ids = updates.map(u => u.id);
      const tenantIds = updates.map(u => u.tenantId);
      await pool.query(
        `UPDATE quotes SET tenant_id = v.tid
         FROM unnest($1::int[], $2::int[]) AS v(qid, tid)
         WHERE quotes.id = v.qid`,
        [ids, tenantIds]
      );

      res.json({ fixed: updates.length });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // My accessible tenant IDs (used by frontend to filter dropdowns)
  app.get("/api/my/tenant-ids", requireAuth, async (req, res) => {
    const workspaceIds = await storage.getTenantIdsByWorkspace(req.workspace!.id);
    if (req.user!.role === "admin") {
      return res.json(workspaceIds);
    }
    const assigned = await storage.getUserTenantIds(req.user!.id, req.workspace!.id);
    res.json(workspaceIds.filter((id) => assigned.includes(id)));
  });

  // ── Settings Routes ─────────────────────────────────────────────────────────

  app.get(api.settings.get.path, requireAuth, async (req, res) => {
    const workspaceSettings = await storage.getSettings(req.workspace!.id);
    const sanitized = sanitizeSettingsResponse(workspaceSettings);
    // Overlay personal default tenant preference if set and accessible
    const { rows: [memberPref] } = await pool.query(
      "SELECT default_tenant_id FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2",
      [req.workspace!.id, req.user!.id],
    );
    let effectiveDefaultTenantId = sanitized.defaultTenantId ?? null;
    if (memberPref?.default_tenant_id != null && (await canAccessTenant(req, memberPref.default_tenant_id))) {
      effectiveDefaultTenantId = memberPref.default_tenant_id;
    } else if (effectiveDefaultTenantId != null && !(await canAccessTenant(req, effectiveDefaultTenantId))) {
      effectiveDefaultTenantId = null;
    }
    res.json({
      ...sanitized,
      defaultTenantId: effectiveDefaultTenantId,
      canEditWorkspaceSettings: req.user!.role === "admin",
    });
  });

  // Personal preference: default assigned tenant (available to all authenticated members; never alters workspace standards)
  app.put("/api/preferences/default-tenant", requireAuth, async (req, res) => {
    try {
      const schema = z.object({ defaultTenantId: z.number().int().positive().nullable() });
      const { defaultTenantId } = schema.parse(req.body);
      if (defaultTenantId != null && !(await canAccessTenant(req, defaultTenantId))) {
        return res.status(403).json({ message: "You do not have access to that tenant." });
      }
      await pool.query(
        "UPDATE workspace_memberships SET default_tenant_id=$3 WHERE workspace_id=$1 AND user_id=$2",
        [req.workspace!.id, req.user!.id, defaultTenantId],
      );
      res.json({ defaultTenantId });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0]?.message ?? "Invalid default tenant preference." });
      }
      res.status(500).json({ message: "Could not save default tenant preference." });
    }
  });

  app.put(api.settings.update.path, requireAdmin, async (req, res) => {
    try {
      const input = api.settings.update.input.parse(req.body);
      const workspaceId = req.workspace!.id;
      const defaultTenantId = (input as { defaultTenantId?: number | null }).defaultTenantId;
      if (defaultTenantId != null && !(await storage.getTenantIdsByWorkspace(workspaceId)).includes(defaultTenantId)) {
        return res.status(403).json({ message: "That tenant is not part of your workspace." });
      }
      if (req.query.tenantId !== undefined) {
        const tenantId = Number(req.query.tenantId);
        const rate = Number(input.highestTechRate);
        if (!Number.isInteger(tenantId) || !(await canAccessPayrollTenant(req, tenantId))) {
          return res.status(403).json({ message: "You don't have access to this tenant's labor rate." });
        }
        if (!Number.isFinite(rate) || rate <= 0) {
          return res.status(400).json({ message: "Enter a valid positive technician hourly rate." });
        }
        await storage.saveTenantLaborRate(workspaceId, tenantId, rate);
        setCachedTechRate(tenantId, rate);
      }
      const { serviceTitanPassword: _ignoredPw, adminPin: _ignoredPin, ...safeInput } = input as any;
      const updated = await storage.updateSettings(workspaceId, {
        ...safeInput,
        highestTechRate: "0.00",
      });
      res.json(sanitizeSettingsResponse(updated));
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      } else {
        res.status(500).json({ message: "Could not save workspace settings." });
      }
    }
  });

  // ── Quotes Routes (SEC-01 Approved Saved Quotes Authorization Model) ─────────
  // Everyone / User: own quotes only (independent of tenant assignment or push permission).
  // Manager: own quotes + other users' quotes associated with their assigned tenants;
  //          may duplicate & recalculate authorized quotes, but NEVER delete another user's quote.
  // Admin: all quotes in current workspace only.
  const canViewQuote = async (req: Request, quote: { userId: number | null; tenantId: number | null }): Promise<boolean> => {
    if (!req.user) return false;
    if (req.user.role === "admin") return true;
    if (quote.userId === req.user.id) return true;
    if (req.user.role === "manager" && quote.tenantId != null) {
      return await canAccessTenant(req, quote.tenantId);
    }
    return false;
  };

  app.get(api.quotes.list.path, requireAuth, async (req, res) => {
    const quotes = await storage.getQuotes(req.workspace!.id);
    if (req.user!.role === "admin") {
      return res.json(quotes);
    }
    if (req.user!.role === "manager") {
      const assignedIds = new Set(await storage.getUserTenantIds(req.user!.id, req.workspace!.id));
      return res.json(
        quotes.filter((q) => q.userId === req.user!.id || (q.tenantId != null && assignedIds.has(q.tenantId))),
      );
    }
    res.json(quotes.filter((q) => q.userId === req.user!.id));
  });

  app.get("/api/quotes/:id", requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid quote ID" });
    const workspaceQuotes = await storage.getQuotes(req.workspace!.id);
    const target = workspaceQuotes.find((q) => q.id === id);
    if (!target) return res.status(404).json({ message: "Quote not found" });
    if (!(await canViewQuote(req, target))) {
      return res.status(403).json({ message: "You don't have permission to view this saved quote." });
    }
    res.json(target);
  });

  app.post(api.quotes.create.path, requireAuth, async (req, res) => {
    try {
      const input = api.quotes.create.input.parse(req.body);
      // SEC-02: Enforce company minimum gross margin server-side for non-manager / non-admin forward GM quotes
      const canOverrideMinGm = req.user!.role === "admin" || req.user!.role === "manager";
      if (!canOverrideMinGm) {
        const wsSettings = await storage.getSettings(req.workspace!.id);
        const minGm = parseFloat(wsSettings.grossMarginMinPercent || "0") || 0;
        if (minGm > 0) {
          let snapshotTargetGm: number | null = null;
          let snapshotMode = input.calculationMode ?? null;
          if (typeof input.calculationSnapshot === "string" && input.calculationSnapshot.trim().length > 0) {
            try {
              const parsed = JSON.parse(input.calculationSnapshot);
              if (typeof parsed?.calculationMode === "string") snapshotMode = parsed.calculationMode;
              const tGm = Number(parsed?.inputs?.targetGm ?? parsed?.inputs?.targetGmPercent);
              if (Number.isFinite(tGm)) snapshotTargetGm = tGm;
            } catch {}
          }
          const isGmMode = snapshotMode === "system_gm" || snapshotMode === "repair_gm";
          const calcGm = parseFloat(String(input.calculatedGrossMargin ?? ""));
          if (isGmMode && snapshotTargetGm !== null && snapshotTargetGm < minGm - 1e-6) {
            return res.status(400).json({
              message: `Target gross margin cannot be below your company's minimum of ${minGm}%.`,
              field: "targetGm",
            });
          }
          if (isGmMode && Number.isFinite(calcGm) && calcGm < minGm - 0.05) {
            return res.status(400).json({
              message: `Target gross margin cannot be below your company's minimum of ${minGm}%.`,
              field: "calculatedGrossMargin",
            });
          }
        }
      }
      // Phase 4 & 5: Server-authoritative hourly technician compensation validation when hourly labor > 0.
      // Never blindly trust client-supplied compensation rates or source classifications.
      // Percentage-based labor, Production Pay, and zero-hour calculations remain allowed without technician compensation.
      if (typeof input.calculationSnapshot === "string" && input.calculationSnapshot.trim().length > 0) {
        try {
          const parsedSnap = JSON.parse(input.calculationSnapshot);
          const snapInputs = parsedSnap?.inputs ?? {};
          const snapLaborMode = String(snapInputs.laborMode ?? "");
          const isHourlyQuote = snapLaborMode === "hours" || snapLaborMode === "dollars";
          const snapHours = Number(snapInputs.laborHours ?? input.laborHoursInput ?? 0);
          const snapTechRate = Number(snapInputs.highestTechRate ?? snapInputs.resolvedTechRate ?? 0);
          if (isHourlyQuote && Number.isFinite(snapHours) && snapHours > 0) {
            if (!Number.isFinite(snapTechRate) || snapTechRate <= 0) {
              return res.status(400).json({
                message: "A valid positive hourly technician pay rate is required to save hourly quotes with positive labor hours.",
                field: "highestTechRate",
              });
            }
            const wsSettings = await storage.getSettings(req.workspace!.id);
            const canTempManual = Boolean(wsSettings.allowManualTechRateOverride || req.user!.role === "admin");
            const autoSyncEntitled = Boolean(req.entitlements?.administratorExempt || req.entitlements?.features?.autoTechCompSync !== false);
            let serverAuthoritativeRate: number | null = null;
            let serverVerifiedSource = "temporary_manual_input";
            const quoteTenantId = input.tenantId != null ? Number(input.tenantId) : null;
            if (quoteTenantId != null && Number.isInteger(quoteTenantId)) {
              const qTenant = await storage.getTenantWithCredentials(quoteTenantId, req.workspace!.id);
              if (qTenant) {
                if (autoSyncEntitled) {
                  const cached = getCachedTechRate(quoteTenantId, {
                    workspaceId: qTenant.workspaceId,
                    tenantId: qTenant.tenantId,
                    clientId: qTenant.clientId,
                    clientSecret: qTenant.clientSecret,
                    appKey: qTenant.appKey,
                  });
                  const stored = !cached ? await storage.getTenantLaborRate(req.workspace!.id, quoteTenantId) : null;
                  const stRate =
                    cached && cached.rate > 0
                      ? cached.rate
                      : stored && Number(stored.rate) > 0 && Date.now() - stored.updatedAt.getTime() <= MAX_STALE_TECH_RATE_AGE_MS
                        ? Number(stored.rate)
                        : null;
                  if (stRate !== null) {
                    serverAuthoritativeRate = stRate;
                    serverVerifiedSource = "servicetitan";
                  }
                }
                if (serverAuthoritativeRate === null && qTenant.manualTechRateFallback != null && Number(qTenant.manualTechRateFallback) > 0) {
                  serverAuthoritativeRate = Number(qTenant.manualTechRateFallback);
                  serverVerifiedSource = "tenant_manual_fallback";
                }
              }
            }
            const matchesServerRate =
              serverAuthoritativeRate !== null && Math.abs(snapTechRate - serverAuthoritativeRate) <= 0.015;
            if (!matchesServerRate && !canTempManual) {
              return res.status(403).json({
                message: "Manual technician pay rates are disabled by your workspace policy. Use the tenant's verified compensation rate or contact a workspace administrator.",
                field: "highestTechRate",
              });
            }
            parsedSnap.serverVerifiedCompensationSource = matchesServerRate ? serverVerifiedSource : "temporary_manual_input";
            input.calculationSnapshot = JSON.stringify(parsedSnap);
          }
        } catch {
          // Malformed JSON snapshots fall through to standard schema validation
        }
      }
      // If the frontend didn't send a tenantId (e.g. tenant selector wasn't visible),
      // auto-assign from the user's access when they have exactly one tenant.
      const workspaceTenantIds = await storage.getTenantIdsByWorkspace(req.workspace!.id);
      const accessibleTenantIds = req.user!.role === "admin"
        ? workspaceTenantIds
        : workspaceTenantIds.filter((tid) => (req.user ? true : false));
      if (input.tenantId == null) {
        if (req.user!.role === "admin") {
          if (accessibleTenantIds.length === 1) input.tenantId = accessibleTenantIds[0];
        } else {
          const assigned = (await storage.getUserTenantIds(req.user!.id, req.workspace!.id)).filter((tid) => workspaceTenantIds.includes(tid));
          if (assigned.length === 1) input.tenantId = assigned[0];
        }
      } else if (!(await canAccessTenant(req, input.tenantId))) {
        return res.status(403).json({ message: "You don't have access to that tenant." });
      }
      const quote = await storage.createQuote(input, req.user!.id, req.workspace!.id);
      res.status(201).json(quote);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
    }
  });

  app.delete(api.quotes.delete.path, requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    const workspaceQuotes = await storage.getQuotes(req.workspace!.id);
    const target = workspaceQuotes.find((q) => q.id === id);
    if (!target) return res.status(404).json({ message: "Quote not found" });
    if (req.user!.role !== "admin" && target.userId !== req.user!.id) {
      return res.status(403).json({ message: "You can only delete your own saved quotes." });
    }
    const result = await storage.deleteQuote(id, req.workspace!.id);
    if (result.forbidden) return res.status(403).json({ message: "Not your quote" });
    res.status(204).send();
  });

  // Duplicate a saved historical quote without silent recalculation
  app.post("/api/quotes/:id/duplicate", requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ message: "Invalid quote ID" });
    }
    const workspaceQuotes = await storage.getQuotes(req.workspace!.id);
    const original = workspaceQuotes.find((q) => q.id === id);
    if (!original) {
      return res.status(404).json({ message: "Quote not found in this workspace." });
    }
    if (!(await canViewQuote(req, original))) {
      return res.status(403).json({ message: "You don't have permission to duplicate this saved quote." });
    }
    const copyTitle = original.title.endsWith(" (Copy)") ? original.title : `${original.title} (Copy)`;
    const duplicated = await storage.createQuote(
      {
        tenantId: original.tenantId,
        title: copyTitle,
        customerName: original.customerName,
        materialsCost: original.materialsCost,
        equipmentCost: original.equipmentCost,
        laborHoursInput: original.laborHoursInput,
        calculatedPrice: original.calculatedPrice,
        calculatedGrossMargin: original.calculatedGrossMargin,
        calculatedEstimatedLabor: original.calculatedEstimatedLabor,
        calculatedMePercent: original.calculatedMePercent,
        calculatedLaborRate: original.calculatedLaborRate,
        taxRateUsedPercent: original.taxRateUsedPercent,
        subcontractorCost: original.subcontractorCost,
        craneCost: original.craneCost,
        permitCost: original.permitCost,
        afterHours: original.afterHours,
        calculationMode: original.calculationMode,
        formulaVersion: original.formulaVersion,
        calculationSnapshot: original.calculationSnapshot,
        sourceQuoteId: original.id,
        lineageAction: "duplicated",
      },
      req.user!.id,
      req.workspace!.id,
    );
    res.status(201).json(duplicated);
  });

  // Preview explicit recalculation of a historical quote using current workspace settings (zero ServiceTitan writes)
  app.post("/api/quotes/:id/recalculate-preview", requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ message: "Invalid quote ID" });
    }
    const workspaceQuotes = await storage.getQuotes(req.workspace!.id);
    const original = workspaceQuotes.find((q) => q.id === id);
    if (!original) {
      return res.status(404).json({ message: "Quote not found in this workspace." });
    }
    if (!(await canViewQuote(req, original))) {
      return res.status(403).json({ message: "You don't have permission to recalculate this saved quote." });
    }
    const currentSettings = await storage.getSettings(req.workspace!.id);
    const effectiveSalesTaxPercent = await resolveTenantEffectiveTaxPercent(
      req.workspace!.id,
      original.tenantId,
      currentSettings.salesTaxPercent,
    );
    const comparison = recalculateHistoricalQuote(original, {
      targetMePercent: parseFloat(currentSettings.targetMePercent) || 23,
      salesTaxPercent: effectiveSalesTaxPercent,
      laborMode: currentSettings.laborMode || "percent",
      laborHourlyRate: parseFloat(currentSettings.laborHourlyRate) || 0,
      laborPercent: parseFloat(currentSettings.laborPercent) || 0,
      laborBurdenPercent: parseFloat(currentSettings.laborBurdenPercent) || 0,
      commissionPercent: parseFloat(currentSettings.commissionPercent) || 0,
      commissionBurdenPercent: parseFloat(currentSettings.commissionBurdenPercent) || 0,
      financingFeePercent: parseFloat(currentSettings.financingFeePercent) || 0,
      additionalCostPolicy: currentSettings.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: currentSettings.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: currentSettings.financingReportingPolicy ?? "legacy",
    });
    if (!comparison.supported) {
      return res.status(422).json({
        message: comparison.reason,
        missingFields: comparison.missingFields,
      });
    }
    res.json({ sourceQuoteId: original.id, ...comparison });
  });

  // Save explicit recalculation as a new quote while keeping the original historical quote immutable
  app.post("/api/quotes/:id/recalculate-save", requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ message: "Invalid quote ID" });
    }
    const workspaceQuotes = await storage.getQuotes(req.workspace!.id);
    const original = workspaceQuotes.find((q) => q.id === id);
    if (!original) {
      return res.status(404).json({ message: "Quote not found in this workspace." });
    }
    if (!(await canViewQuote(req, original))) {
      return res.status(403).json({ message: "You don't have permission to recalculate this saved quote." });
    }
    const currentSettings = await storage.getSettings(req.workspace!.id);
    const effectiveSalesTaxPercent = await resolveTenantEffectiveTaxPercent(
      req.workspace!.id,
      original.tenantId,
      currentSettings.salesTaxPercent,
    );
    const comparison = recalculateHistoricalQuote(original, {
      targetMePercent: parseFloat(currentSettings.targetMePercent) || 23,
      salesTaxPercent: effectiveSalesTaxPercent,
      laborMode: currentSettings.laborMode || "percent",
      laborHourlyRate: parseFloat(currentSettings.laborHourlyRate) || 0,
      laborPercent: parseFloat(currentSettings.laborPercent) || 0,
      laborBurdenPercent: parseFloat(currentSettings.laborBurdenPercent) || 0,
      commissionPercent: parseFloat(currentSettings.commissionPercent) || 0,
      commissionBurdenPercent: parseFloat(currentSettings.commissionBurdenPercent) || 0,
      financingFeePercent: parseFloat(currentSettings.financingFeePercent) || 0,
      additionalCostPolicy: currentSettings.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: currentSettings.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: currentSettings.financingReportingPolicy ?? "legacy",
    });
    if (!comparison.supported) {
      return res.status(422).json({
        message: comparison.reason,
        missingFields: comparison.missingFields,
      });
    }
    const saved = await storage.createQuote(
      {
        tenantId: original.tenantId,
        title: `${original.title} (Recalculated)`,
        customerName: original.customerName,
        materialsCost: original.materialsCost,
        equipmentCost: original.equipmentCost,
        laborHoursInput: original.laborHoursInput,
        calculatedPrice: comparison.recalculatedPrice.toFixed(2),
        calculatedGrossMargin: comparison.recalculatedGrossMarginPercent.toFixed(2),
        calculatedEstimatedLabor: comparison.recalculatedEstimatedLabor.toFixed(2),
        calculatedMePercent: comparison.recalculatedMePercent.toFixed(2),
        calculatedLaborRate: original.calculatedLaborRate,
        taxRateUsedPercent: effectiveSalesTaxPercent.toFixed(2),
        subcontractorCost: original.subcontractorCost,
        craneCost: original.craneCost,
        permitCost: original.permitCost,
        afterHours: original.afterHours,
        calculationMode: comparison.calculationMode,
        formulaVersion: comparison.currentFormulaVersion,
        calculationSnapshot: comparison.snapshotJson,
        sourceQuoteId: original.id,
        lineageAction: "recalculated",
      },
      req.user!.id,
      req.workspace!.id,
    );
    res.status(201).json(saved);
  });

  // Tenant API responses only expose whether credentials are saved, never their values.
  const sanitizeTenant = (tenant: any) => ({
    id: tenant.id,
    workspaceId: tenant.workspaceId,
    name: tenant.name,
    tenantId: tenant.tenantId,
    clientId: "",
    clientIdHint: tenant.clientId ? `••••${String(tenant.clientId).slice(-4)}` : "",
    clientSecret: "",
    appKey: "",
    hasClientId: !!tenant.clientId,
    hasClientSecret: !!tenant.clientSecretEncrypted,
    locationId: tenant.locationId,
    zipCode: tenant.zipCode ?? "",
    taxJurisdiction: tenant.taxJurisdiction,
    taxCity: tenant.taxCity,
    taxState: tenant.taxState,
    taxCounty: tenant.taxCounty,
    taxStateRate: tenant.taxStateRate,
    taxCountyRate: tenant.taxCountyRate,
    taxCityRate: tenant.taxCityRate,
    taxDistrictRate: tenant.taxDistrictRate,
    combinedTaxRate: tenant.combinedTaxRate,
    taxRateSource: tenant.taxRateSource,
    taxStatus: tenant.taxStatus,
    taxRetrievedAt: tenant.taxRetrievedAt,
    taxEffectiveDate: tenant.taxEffectiveDate,
    taxManualOverride: tenant.taxManualOverride,
    taxLastVerifiedAt: tenant.taxLastVerifiedAt,
    isActive: tenant.isActive,
    sortOrder: tenant.sortOrder,
    afterHoursMultiplier: tenant.afterHoursMultiplier ?? 1.5,
    afterHoursTechPayMultiplier: tenant.afterHoursTechPayMultiplier ?? 1.5,
    manualTechRateFallback: tenant.manualTechRateFallback ?? null,
    manualTechRateUpdatedAt: tenant.manualTechRateUpdatedAt ?? null,
    manualTechRateUpdatedByUserId: tenant.manualTechRateUpdatedByUserId ?? null,
    createdAt: tenant.createdAt,
  });

  // Official TaxJar rate lookup. When no server token is configured, clients
  // can continue with manual entry and the public TaxJar calculator.
  app.get("/api/tax-rate/:zip", requireUserOrAdmin, async (req, res) => {
    const zip = String(req.params.zip).trim();
    if (!/^\d{5}$/.test(zip)) {
      return res.status(400).json({ message: "Enter a valid 5-digit ZIP code." });
    }
    const token = process.env.TAXJAR_API_KEY;
    if (!token) {
      return res.status(503).json({
        code: "taxjar_not_configured",
        message: "TaxJar lookups are not enabled for this app. Use manual entry or the public calculator.",
      });
    }
    try {
      const upstream = await fetch(`https://api.taxjar.com/v2/rates/${encodeURIComponent(zip)}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!upstream.ok) {
        return res.status(502).json({
          message: upstream.status === 401
            ? "TaxJar rejected the configured API token."
            : "TaxJar could not return a rate for that ZIP code.",
        });
      }
      const payload = await upstream.json() as { rate?: Record<string, unknown> };
      const rate = payload.rate;
      const combined = Number(rate?.combined_rate);
      if (!rate || !Number.isFinite(combined) || combined < 0 || combined > 1) {
        return res.status(502).json({ message: "TaxJar did not return a valid combined rate." });
      }
      res.json({
        zip,
        city: rate.city ?? null,
        state: rate.state ?? null,
        county: rate.county ?? null,
        combinedRate: Number((combined * 100).toFixed(4)),
        source: "taxjar",
        status: "ambiguous",
        note: "ZIP-based reference only. Confirm the exact business address and jurisdiction before using this rate.",
      });
    } catch {
      res.status(502).json({ message: "TaxJar rate lookup failed." });
    }
  });

  // Location Routes
  app.get("/api/locations", requireAuth, async (req, res) => {
    const allLocations = await storage.getLocations(req.workspace!.id);
    res.json(allLocations);
  });

  app.post("/api/locations", requireWorkspaceOwner, async (req, res) => {
    try {
      const { name, salesTaxPercent } = req.body;
      if (!name || !name.trim()) {
        return res.status(400).json({ message: "Location name is required" });
      }
      const taxVal = parseFloat(salesTaxPercent);
      if (isNaN(taxVal) || taxVal < 0 || taxVal > 100) {
        return res.status(400).json({ message: "Sales tax must be a number between 0 and 100" });
      }
      const location = await storage.createLocation({
        name: name.trim(),
        salesTaxPercent: String(taxVal),
        workspaceId: req.workspace!.id,
      });
      res.status(201).json(location);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.put("/api/locations/:id", requireWorkspaceOwner, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    try {
      const existing = await storage.getLocation(id);
      if (!existing || existing.workspaceId !== req.workspace!.id) return res.status(404).json({ message: "Location not found" });
      const { name, salesTaxPercent } = req.body;
      const updates: any = {};
      if (name !== undefined) updates.name = name.trim();
      if (salesTaxPercent !== undefined) {
        const taxVal = parseFloat(salesTaxPercent);
        if (isNaN(taxVal) || taxVal < 0 || taxVal > 100) {
          return res.status(400).json({ message: "Sales tax must be a number between 0 and 100" });
        }
        updates.salesTaxPercent = String(taxVal);
      }
      const location = await storage.updateLocation(id, updates);
      res.json(location);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.delete("/api/locations/:id", requireWorkspaceOwner, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    try {
      const existing = await storage.getLocation(id);
      if (!existing || existing.workspaceId !== req.workspace!.id) return res.status(404).json({ message: "Location not found" });
      await storage.deleteLocation(id);
      res.status(204).end();
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Minimal tenant payload for non-admin members (never exposes external tenant IDs, client IDs, ZIPs, or credentials)
  const sanitizeTenantForMember = (tenant: any) => ({
    id: tenant.id,
    workspaceId: tenant.workspaceId,
    name: tenant.name,
    locationId: tenant.locationId,
    combinedTaxRate: tenant.combinedTaxRate,
    taxStatus: tenant.taxStatus,
    afterHoursMultiplier: tenant.afterHoursMultiplier ?? 1.5,
    afterHoursTechPayMultiplier: tenant.afterHoursTechPayMultiplier ?? 1.5,
    hasManualTechRateFallback: Boolean(tenant.manualTechRateFallback && Number(tenant.manualTechRateFallback) > 0),
    isActive: tenant.isActive,
    sortOrder: tenant.sortOrder,
  });

  // Tenant Routes
  // Uses requireAuth so assigned tenants populate calculator selectors cleanly,
  // while non-admins receive ONLY their explicitly assigned tenants with minimal non-administrative metadata.
  app.get(api.tenants.list.path, requireAuth, async (req, res) => {
    const tenants = await storage.getTenants(req.workspace!.id);
    if (req.user!.role === "admin") {
      return res.json(tenants.map(sanitizeTenant));
    }
    const assigned = await storage.getUserTenantIds(req.user!.id, req.workspace!.id);
    res.json(tenants.filter((t) => assigned.includes(t.id)).map(sanitizeTenantForMember));
  });

  app.get(api.tenants.get.path, requireUserOrAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    if (!(await canAccessTenant(req, id))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    const tenant = await storage.getTenant(id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    res.json(req.user!.role === "admin" ? sanitizeTenant(tenant) : sanitizeTenantForMember(tenant));
  });

  app.post(api.tenants.create.path, requireWorkspaceOwner, async (req, res) => {
    try {
      const input = api.tenants.create.input.parse(req.body);
      if (!input.name.trim() || !/^\d+$/.test(input.tenantId) || !input.clientId.trim() || !input.clientSecret) {
        return res.status(400).json({ message: "Name, numeric tenant ID, client ID, and client secret are required." });
      }
      if (input.locationId != null && (await storage.getLocation(input.locationId))?.workspaceId !== req.workspace!.id) {
        return res.status(403).json({ message: "That location is not part of your workspace." });
      }
      const zipCode = z.string().trim().regex(/^\d{5}(-\d{4})?$/, "Enter a valid ZIP code.").parse(req.body?.zipCode).slice(0, 5);
      const existing = await storage.getTenants(req.workspace!.id);
      if (existing.some((tenant) => tenant.tenantId === input.tenantId)) {
        return res.status(409).json({ message: "That ServiceTitan tenant ID is already connected to this workspace." });
      }
      const tenant = await storage.createTenant({
        ...input,
        workspaceId: req.workspace!.id,
        clientSecret: "",
        clientSecretEncrypted: encryptCredential(input.clientSecret),
        appKey: "",
        zipCode,
      });
      res.status(201).json(sanitizeTenant(tenant));
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      } else {
        res.status(503).json({ message: "Unable to securely save tenant credentials. Check the server encryption configuration." });
      }
    }
  });

  app.put(api.tenants.update.path, requireWorkspaceOwner, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    if (!(await canAccessTenant(req, id))) {
      return res.status(404).json({ message: "Tenant not found." });
    }
    try {
      const input = api.tenants.update.input.parse(req.body);
      if (input.locationId != null && (await storage.getLocation(input.locationId))?.workspaceId !== req.workspace!.id) {
        return res.status(403).json({ message: "That location is not part of your workspace." });
      }
      
      // If credentials are empty strings, remove them to preserve existing
      const updateData: Record<string, any> = { ...input };
      if (req.body.zipCode !== undefined && req.body.zipCode !== "") {
        updateData.zipCode = z.string().trim().regex(/^\d{5}(-\d{4})?$/, "Enter a valid ZIP code.").parse(req.body.zipCode).slice(0, 5);
        const current = await storage.getTenant(id);
        if (current?.zipCode !== updateData.zipCode) {
          Object.assign(updateData, {
            taxStatus: "pending", combinedTaxRate: null, taxRateSource: null,
            taxJurisdiction: null, taxStateRate: null, taxCountyRate: null,
            taxCityRate: null, taxDistrictRate: null, taxManualOverride: false,
            taxLastVerifiedAt: null, taxRetrievedAt: null,
          });
        }
      }
      if (updateData.clientId === '') delete updateData.clientId;
      if (updateData.clientId?.startsWith("••••")) delete updateData.clientId;
      if (updateData.clientSecret) {
        updateData.clientSecretEncrypted = encryptCredential(updateData.clientSecret);
        updateData.clientSecret = "";
      } else {
        delete updateData.clientSecret;
      }
      delete updateData.appKey;
      const tenantId = String(updateData.tenantId ?? "").trim();
      if (tenantId) {
        const duplicate = (await storage.getTenants(req.workspace!.id))
          .some((tenant) => tenant.id !== id && tenant.tenantId === tenantId);
        if (duplicate) return res.status(409).json({ message: "That ServiceTitan tenant ID is already connected to this workspace." });
      }
      
      const changed = await changeConnection(id, { tenantId: tenantId || undefined, clientId: updateData.clientId }, async (tx) => {
        await tx.update(tenants).set({ ...updateData, updatedAt: new Date() }).where(eq(tenants.id, id));
      });
      if (!changed) return res.status(409).json({ code: "push_in_progress", message: ACTIVE_PUSH_MESSAGE });
      const tenant = await storage.getTenant(id);
      if (!tenant) {
        return res.status(404).json({ message: "Tenant not found" });
      }
      res.json(sanitizeTenant(tenant));
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      } else {
        res.status(503).json({ message: "Unable to securely update tenant credentials. Check the server encryption configuration." });
      }
    }
  });

  app.delete(api.tenants.delete.path, requireWorkspaceOwner, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    if (!(await canAccessTenant(req, id))) {
      return res.status(404).json({ message: "Tenant not found." });
    }
    const removed = await changeConnection(id, null, async (tx) => {
      await tx.delete(tenants).where(eq(tenants.id, id));
    });
    if (!removed) return res.status(409).json({ code: "push_in_progress", message: ACTIVE_PUSH_MESSAGE });
    res.status(204).send();
  });

  // Reorder tenants
  app.post("/api/tenants/reorder", requireWorkspaceOwner, async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (!Array.isArray(orderedIds) || !orderedIds.every(id => typeof id === 'number')) {
        return res.status(400).json({ message: "orderedIds must be an array of numbers" });
      }
      
      // Validate that orderedIds matches all existing tenant IDs
      const existingTenants = await storage.getTenants(req.workspace!.id);
      const existingIds = new Set(existingTenants.map(t => t.id));
      const submittedIds = new Set(orderedIds);
      
      if (orderedIds.length !== existingTenants.length) {
        return res.status(400).json({ message: "orderedIds must contain all tenant IDs" });
      }
      
      for (const id of orderedIds) {
        if (!existingIds.has(id)) {
          return res.status(400).json({ message: `Invalid tenant ID: ${id}` });
        }
      }
      
      if (submittedIds.size !== orderedIds.length) {
        return res.status(400).json({ message: "orderedIds contains duplicate IDs" });
      }
      
      await storage.reorderTenants(orderedIds);
      res.json({ success: true });
    } catch (err) {
      console.error("Reorder error:", err);
      res.status(500).json({ message: "Failed to reorder tenants" });
    }
  });

  // Credential values are never returned; the UI can rotate them by supplying a new value.
  app.get("/api/tenants/:id/full", requireWorkspaceOwner, async (req, res) => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    if (!(await canAccessTenant(req, id))) {
      return res.status(404).json({ message: "Tenant not found." });
    }
    const tenant = await storage.getTenant(id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    res.json(sanitizeTenant(tenant));
  });

  // ServiceTitan API Routes
  app.post("/api/servicetitan/:tenantId/test", requireAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ success: false, message: "Invalid tenant ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ success: false, message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ success: false, message: "You don't have access to this tenant" });
    }
    try {
      const stApi = new ServiceTitanAPI(tenant);
      await stApi.testConnection();
      // Also try to fetch categories to verify full API access
      const categories = await stApi.getCategories();
      await pool.query(`INSERT INTO platform_connection_health(tenant_id,status,last_test_at,last_success_at)
        VALUES($1,'connected',now(),now()) ON CONFLICT(tenant_id) DO UPDATE
        SET status='connected',last_test_at=now(),last_success_at=now()`,[tenantId]);
      res.json({ 
        success: true, 
        message: `Connected successfully! Found ${categories.length} categories.`
      });
    } catch (err: any) {
      res.json({ 
        success: false, 
        message: err.message || "Failed to connect to ServiceTitan"
      });
    }
  });

  // Background prefetch: warm the tech-rate cache for every tenant the user can access.
  // Returns 202 immediately — no data is sent back to the client.
  // This endpoint is intentionally opaque: callers only learn that the prefetch was accepted.
  app.post("/api/servicetitan/prefetch-all-tech-rates", requireUserOrAdmin, async (req, res) => {
    res.status(202).end();
    // Phase 5 Commercial Entitlement Enforcement: do not invoke ServiceTitan payroll sync for plans without autoTechCompSync (e.g. Starter)
    if (!req.entitlements?.administratorExempt && req.entitlements?.features?.autoTechCompSync === false) {
      return;
    }
    // Resolve the tenant list for this user
    const user = req.user!;
    let tenantIds: number[];
    try {
      if (user.role === "admin") {
        const all = await storage.getTenants(req.workspace!.id);
        tenantIds = all.filter((t) => t.isActive).map((t) => t.id);
      } else {
        tenantIds = await storage.getUserTenantIds(user.id, req.workspace!.id);
      }
    } catch {
      return;
    }
    // Fire background fetch for each tenant — no await, no error surface to client
    for (const id of tenantIds) {
      storage.getTenantWithCredentials(id, req.workspace!.id).then((tenant) => {
        if (!tenant) return;
        const scope = {
          workspaceId: tenant.workspaceId,
          tenantId: tenant.tenantId,
          clientId: tenant.clientId,
          clientSecret: tenant.clientSecret,
          appKey: tenant.appKey,
        };
        const cached = getCachedTechRate(id, scope);
        if (cached) return; // already warm for current credentials
        return storage.getTenantLaborRate(req.workspace!.id, id).then(async (storedRate) => {
          if (storedRate && Date.now() - storedRate.updatedAt.getTime() <= TECH_RATE_CACHE_TTL_MS) {
            setCachedTechRate(id, Number(storedRate.rate), scope);
            return;
          }
          const api = new ServiceTitanAPI(tenant);
          const { rate } = await api.getHighestTechnicianRate();
          setCachedTechRate(id, rate, scope);
          await storage.saveTenantLaborRate(req.workspace!.id, id, rate);
        });
      }).catch(() => {});
    }
  });

  // Admin-only endpoint to set or clear a tenant-specific persistent manual technician compensation fallback.
  // Manual compensation is a fallback, not a replacement for ServiceTitan as the primary source of truth.
  app.put("/api/tenants/:id/manual-tech-rate", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    const existing = await storage.getTenant(id);
    if (!existing || existing.workspaceId !== req.workspace!.id) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    const raw = req.body?.manualTechRateFallback;
    if (raw === null || raw === "") {
      await pool.query(
        `UPDATE tenants
         SET manual_tech_rate_fallback = NULL, manual_tech_rate_updated_at = NOW(), manual_tech_rate_updated_by_user_id = $2, updated_at = NOW()
         WHERE id = $1 AND workspace_id = $3`,
        [id, req.user!.id, req.workspace!.id],
      );
      const updated = await storage.getTenant(id);
      return res.json(sanitizeTenant(updated!));
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1000) {
      return res.status(400).json({ message: "Manual technician pay rate must be a finite positive hourly rate." });
    }
    await pool.query(
      `UPDATE tenants
       SET manual_tech_rate_fallback = $2, manual_tech_rate_updated_at = NOW(), manual_tech_rate_updated_by_user_id = $3, updated_at = NOW()
       WHERE id = $1 AND workspace_id = $4`,
      [id, parsed.toFixed(2), req.user!.id, req.workspace!.id],
    );
    const updated = await storage.getTenant(id);
    return res.json(sanitizeTenant(updated!));
  });

  // Fetch the highest technician pay rate following the 4-tier Compensation Resolution Hierarchy:
  // 1. Highest valid positive hourly technician pay rate retrieved from ServiceTitan (auto-restores when available)
  // 2. Valid administrator-configured manual fallback for the selected tenant
  // 3. Explicit temporary manual compensation input when permitted by workspace policy (allowManualTechRateOverride / admin)
  // 4. Blocked if no valid compensation rate is available (never substitute customer billing rate or $0)
  app.get("/api/servicetitan/:tenantId/highest-tech-rate", requireAuth, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessPayrollTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    const wsSettings = await storage.getSettings(req.workspace!.id);
    const allowManualOverride = Boolean(wsSettings.allowManualTechRateOverride || req.user!.role === "admin");
    const manualFallbackRaw = tenant.manualTechRateFallback != null ? Number(tenant.manualTechRateFallback) : null;
    const manualFallbackRate =
      manualFallbackRaw !== null && Number.isFinite(manualFallbackRaw) && manualFallbackRaw > 0
        ? manualFallbackRaw
        : null;
    const manualFallbackUpdatedAt = tenant.manualTechRateUpdatedAt ? tenant.manualTechRateUpdatedAt.toISOString() : null;
    const forceRefresh = req.query.refresh === "true" || req.query.refresh === "1";
    const autoSyncEntitled = Boolean(req.entitlements?.administratorExempt || req.entitlements?.features?.autoTechCompSync !== false);

    // Phase 5 Commercial Entitlement Enforcement:
    // Starter supports valid manually configured technician compensation without automatic ServiceTitan payroll sync.
    if (!autoSyncEntitled) {
      if (manualFallbackRate !== null) {
        return res.json({
          rate: manualFallbackRate,
          source: "tenant_manual_fallback",
          status: "manual_only_tier",
          retrievedAt: manualFallbackUpdatedAt,
          isStale: false,
          ageMs: null,
          activeTechCount: null,
          positiveRateCount: null,
          zeroRateCount: null,
          missingRateCount: null,
          warningMessage: "Starter plan uses manually configured technician compensation. Upgrade to Growth or above for automatic ServiceTitan technician compensation synchronization.",
          errorMessage: null,
          manualFallbackRate,
          manualFallbackUpdatedAt,
          allowManualOverride,
          blocked: false,
        });
      }
      return res.json({
        rate: null,
        source: "unavailable",
        status: "manual_only_tier",
        retrievedAt: null,
        isStale: false,
        ageMs: null,
        activeTechCount: null,
        positiveRateCount: null,
        zeroRateCount: null,
        missingRateCount: null,
        warningMessage: "Starter plan supports manual technician compensation without automatic ServiceTitan sync. Configure a tenant manual technician pay rate or enter an authorized manual rate to complete hourly calculations.",
        errorMessage: null,
        manualFallbackRate: null,
        manualFallbackUpdatedAt,
        allowManualOverride,
        blocked: true,
      });
    }

    const scope = {
      workspaceId: tenant.workspaceId,
      tenantId: tenant.tenantId,
      clientId: tenant.clientId,
      clientSecret: tenant.clientSecret,
      appKey: tenant.appKey,
    };

    const buildCompletenessWarning = (rate: number, activeCount?: number | null, zeroCount?: number | null, missingCount?: number | null) => {
      const incomplete = (zeroCount ?? 0) + (missingCount ?? 0);
      if (incomplete > 0 && activeCount && activeCount > 0) {
        return `Using highest valid ServiceTitan rate ($${rate.toFixed(2)}/hr), but ${incomplete} of ${activeCount} active technician(s) have zero or missing pay rates. Missing technician compensation records could affect the accuracy of the highest-rate calculation.`;
      }
      return null;
    };

    // Tier 1 (Cache): Serve from fresh credential-scoped in-memory cache unless forceRefresh requested
    if (!forceRefresh) {
      const cached = getCachedTechRate(tenantId, scope);
      if (cached && cached.rate > 0) {
        const ageMs = Date.now() - cached.cachedAt;
        const warning = cached.warningMessage ?? buildCompletenessWarning(cached.rate, cached.activeTechCount, cached.zeroRateCount, cached.missingRateCount);
        return res.json({
          rate: cached.rate,
          source: "servicetitan_cache",
          status: warning ? "servicetitan_partial" : "servicetitan_valid",
          retrievedAt: new Date(cached.cachedAt).toISOString(),
          isStale: false,
          ageMs,
          activeTechCount: cached.activeTechCount ?? null,
          positiveRateCount: cached.positiveRateCount ?? null,
          zeroRateCount: cached.zeroRateCount ?? null,
          missingRateCount: cached.missingRateCount ?? null,
          warningMessage: warning,
          errorMessage: null,
          manualFallbackRate,
          manualFallbackUpdatedAt,
          allowManualOverride,
          blocked: false,
        });
      }

      // Tier 1 (DB cache within TTL)
      const storedRate = await storage.getTenantLaborRate(req.workspace!.id, tenantId);
      if (storedRate && Number(storedRate.rate) > 0 && Date.now() - storedRate.updatedAt.getTime() <= TECH_RATE_CACHE_TTL_MS) {
        const rate = Number(storedRate.rate);
        const ageMs = Date.now() - storedRate.updatedAt.getTime();
        const warning = buildCompletenessWarning(rate, storedRate.activeTechCount, storedRate.zeroRateTechCount, storedRate.missingRateTechCount);
        setCachedTechRate(tenantId, rate, scope, {
          cachedAt: storedRate.updatedAt.getTime(),
          activeTechCount: storedRate.activeTechCount,
          zeroRateCount: storedRate.zeroRateTechCount,
          missingRateCount: storedRate.missingRateTechCount,
          warningMessage: warning,
        });
        return res.json({
          rate,
          source: "servicetitan_cache",
          status: warning ? "servicetitan_partial" : "servicetitan_valid",
          retrievedAt: storedRate.updatedAt.toISOString(),
          isStale: false,
          ageMs,
          activeTechCount: storedRate.activeTechCount,
          positiveRateCount: null,
          zeroRateCount: storedRate.zeroRateTechCount,
          missingRateCount: storedRate.missingRateTechCount,
          warningMessage: warning,
          errorMessage: null,
          manualFallbackRate,
          manualFallbackUpdatedAt,
          allowManualOverride,
          blocked: false,
        });
      }
    }

    // Tier 1 (Live ServiceTitan fetch)
    const apiClient = new ServiceTitanAPI(tenant);
    const live = await apiClient.getTechnicianCompensationStatus();
    if (live.rate !== null && live.rate > 0) {
      const now = new Date();
      setCachedTechRate(tenantId, live.rate, scope, {
        cachedAt: now.getTime(),
        activeTechCount: live.activeTechCount,
        positiveRateCount: live.positiveRateCount,
        zeroRateCount: live.zeroRateCount,
        missingRateCount: live.missingRateCount,
        warningMessage: live.warningMessage,
      });
      await storage.saveTenantLaborRate(req.workspace!.id, tenantId, live.rate, {
        activeTechCount: live.activeTechCount,
        missingRateTechCount: live.missingRateCount,
        zeroRateTechCount: live.zeroRateCount,
      });
      return res.json({
        rate: live.rate,
        source: "servicetitan",
        status: live.status,
        retrievedAt: now.toISOString(),
        isStale: false,
        ageMs: 0,
        activeTechCount: live.activeTechCount,
        positiveRateCount: live.positiveRateCount,
        zeroRateCount: live.zeroRateCount,
        missingRateCount: live.missingRateCount,
        warningMessage: live.warningMessage,
        errorMessage: null,
        manualFallbackRate,
        manualFallbackUpdatedAt,
        allowManualOverride,
        blocked: false,
      });
    }

    // If live ServiceTitan call failed with a temporary API error, check whether stale cached ServiceTitan data exists
    // within the bounded maximum stale-cache age (MAX_STALE_TECH_RATE_AGE_MS = 24 hours). Indefinitely stale data is never used.
    if (live.status === "api_error") {
      const staleMem = getStaleCachedTechRate(tenantId, scope, MAX_STALE_TECH_RATE_AGE_MS);
      const storedRate = !staleMem ? await storage.getTenantLaborRate(req.workspace!.id, tenantId) : null;
      const storedAgeMs = storedRate ? Date.now() - storedRate.updatedAt.getTime() : Infinity;
      const storedWithinStaleCap = storedRate && Number(storedRate.rate) > 0 && storedAgeMs <= MAX_STALE_TECH_RATE_AGE_MS;
      const staleRate = staleMem?.rate ?? (storedWithinStaleCap ? Number(storedRate!.rate) : null);
      const staleAt = staleMem ? staleMem.cachedAt : storedWithinStaleCap ? storedRate!.updatedAt.getTime() : null;
      if (staleRate !== null && staleRate > 0 && staleAt !== null) {
        const ageMs = Date.now() - staleAt;
        return res.json({
          rate: staleRate,
          source: "servicetitan_cache_stale",
          status: "api_error",
          retrievedAt: new Date(staleAt).toISOString(),
          isStale: true,
          ageMs,
          activeTechCount: staleMem?.activeTechCount ?? storedRate?.activeTechCount ?? null,
          positiveRateCount: staleMem?.positiveRateCount ?? null,
          zeroRateCount: staleMem?.zeroRateCount ?? storedRate?.zeroRateTechCount ?? null,
          missingRateCount: staleMem?.missingRateCount ?? storedRate?.missingRateTechCount ?? null,
          warningMessage: `ServiceTitan is temporarily unavailable. Using stale cached technician pay rate ($${staleRate.toFixed(2)}/hr) last retrieved ${Math.round(ageMs / 60000)} minute(s) ago.`,
          errorMessage: live.errorMessage,
          manualFallbackRate,
          manualFallbackUpdatedAt,
          allowManualOverride,
          blocked: false,
        });
      }
    }

    // Tier 2: Administrator-configured tenant manual fallback
    if (manualFallbackRate !== null) {
      return res.json({
        rate: manualFallbackRate,
        source: "tenant_manual_fallback",
        status: live.status,
        retrievedAt: manualFallbackUpdatedAt,
        isStale: false,
        ageMs: null,
        activeTechCount: live.activeTechCount,
        positiveRateCount: live.positiveRateCount,
        zeroRateCount: live.zeroRateCount,
        missingRateCount: live.missingRateCount,
        warningMessage: live.warningMessage ?? live.errorMessage,
        errorMessage: live.errorMessage,
        manualFallbackRate,
        manualFallbackUpdatedAt,
        allowManualOverride,
        blocked: false,
      });
    }

    // Tier 3 / 4: Unavailable (calculators block hourly pricing unless authorized temporary manual rate is supplied)
    return res.json({
      rate: null,
      source: "unavailable",
      status: live.status,
      retrievedAt: null,
      isStale: false,
      ageMs: null,
      activeTechCount: live.activeTechCount,
      positiveRateCount: live.positiveRateCount,
      zeroRateCount: live.zeroRateCount,
      missingRateCount: live.missingRateCount,
      warningMessage: live.warningMessage,
      errorMessage: live.errorMessage,
      manualFallbackRate: null,
      manualFallbackUpdatedAt,
      allowManualOverride,
      blocked: true,
    });
  });

  app.get("/api/servicetitan/:tenantId/categories", requirePushAccess, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    try {
      const api = new ServiceTitanAPI(tenant);
      const categories = await api.getCategories();
      res.json(categories.filter((c: any) => c.active !== false && (!c.categoryType || c.categoryType === "Services")));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/servicetitan/:tenantId/services", requirePushAccess, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    try {
      const api = new ServiceTitanAPI(tenant);
      const services = await api.getServices(categoryId);
      res.json(services);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/servicetitan/:tenantId/gl-accounts", requirePushAccess, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    try {
      const api = new ServiceTitanAPI(tenant);
      const accounts = await api.getGLAccounts();
      res.json(accounts);
    } catch (err: any) {
      console.error(`[GLAccounts] Error fetching GL accounts:`, err.message);
      res.status(500).json({ message: err.message });
    }
  });
  
  // Debug endpoint to get a single service with full details
  app.get("/api/servicetitan/:tenantId/services/:serviceId/debug", requireUserOrAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    const serviceId = Number(req.params.serviceId);
    if (isNaN(tenantId) || isNaN(serviceId)) {
      return res.status(400).json({ message: "Invalid tenant ID or service ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    try {
      const api = new ServiceTitanAPI(tenant);
      const service = await api.getServiceById(serviceId);
      res.json(service);
    } catch (err: any) {
      console.error(`[ServiceDebug] Error:`, err.message);
      res.status(500).json({ message: err.message });
    }
  });

  /** The calculator values shown in Push History. Everything else in the record is set by the server. */
  const snapshotNumber = z.union([z.string(), z.number()]).transform(Number).pipe(z.number().finite()).transform(String);
  const taskHistorySchema = z.object({
    pushType: z.enum(["new_system", "new_repair"]),
    targetMePercent: snapshotNumber,
    salesTaxPercent: snapshotNumber,
    laborMode: z.string().min(1).max(20),
    laborHourlyRate: snapshotNumber,
    laborPercent: snapshotNumber,
    laborBurdenPercent: snapshotNumber,
    commissionPercent: snapshotNumber,
    commissionBurdenPercent: snapshotNumber,
    financingFeePercent: snapshotNumber,
    roundUp: z.boolean(),
  }).strict();

  const createServiceSchema = z.object({
    code: z.string().min(1, "Code is required").max(31, "Code must be 31 characters or less"),
    displayName: z.string().min(1, "Name is required"),
    description: z.string().trim().min(1, "Description is required"),
    warranty: z.object({ duration: z.number(), description: z.string() }).optional(),
    taxable: z.boolean().optional(),
    active: z.boolean().optional(),
    price: z.number().min(0, "Price must be non-negative").optional(),
    memberPrice: z.number().min(0).optional(),
    hours: z.number().min(0, "Hours must be non-negative").optional(),
    categories: z.array(z.number()).optional(),
    account: z.string().optional(), // Account is a string name like "Sales", not a numeric ID
    allowDiscountCodes: z.boolean().optional(),
    allowMembershipDiscounts: z.boolean().optional(),
  });

  app.post("/api/servicetitan/:tenantId/services", requireUserOrAdmin, async (req, res) => {
    // Every answer says what happened, so the screen never has to guess from a status code.
    const notCreated = (status: number, body: object) => res.status(status).json({ outcome: "not_created", ...body });
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return notCreated(400, { message: "Invalid tenant ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return notCreated(404, { message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return notCreated(403, { message: "You don't have access to this tenant" });
    }
    if (!isPushPermissionAllowed(req.user?.role, req.user?.pushPermission, "add_new")) {
      return notCreated(403, { message: "You don't have permission to add new tasks" });
    }
    let validatedBody;
    let taskHistory: z.infer<typeof taskHistorySchema>;
    try {
      validatedBody = createServiceSchema.parse(req.body);
      const snapshot = taskHistorySchema.safeParse(req.body?.history);
      if (!snapshot.success) {
        return notCreated(400, { message: "The pricing details for Push History are missing or invalid. Reload the page and try again.", field: "history" });
      }
      taskHistory = snapshot.data;
      if (validatedBody.price !== undefined && (!Number.isFinite(validatedBody.price) || validatedBody.price < 0)) {
        return notCreated(400, { message: "Calculated task price must be a finite non-negative amount." });
      }
    } catch (err: any) {
      if (err instanceof z.ZodError) {
        return notCreated(400, {
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      return notCreated(400, { message: err.message });
    }

    const itemLimit = req.entitlements?.administratorExempt ? null : (req.entitlements?.features?.pricebookItemLimit ?? null);
    const provisionalKey = `pending-create:${randomUUID()}:${validatedBody.code}`;
    const capacity = await reserveManagedItemCapacity({
      workspaceId: req.workspace!.id,
      tenantId,
      externalServiceIds: [provisionalKey],
      limit: itemLimit,
      operationType: "create",
    });
    if (!capacity.allowed) {
      return notCreated(409, {
        code: "managed_item_limit_reached",
        message: capacity.message,
        currentCount: capacity.currentCount,
        limit: capacity.limit,
      });
    }

    let reservationAttempt;
    try {
      reservationAttempt = await acquireExternalTenantReservation({
        externalTenantId: tenant.tenantId,
        environment: (tenant as any).isIntegration ? "integration" : "production",
        operationType: "create_service",
        operationId: `create-${tenantId}-${Date.now()}`,
        workspaceId: req.workspace!.id,
        tenantDbId: tenantId,
        initiatedByUserId: req.user?.id ?? null,
      });
    } catch (err: any) {
      console.error(`[CreateService] Could not hold tenant ${tenantId}:`, err.message);
      await releaseManagedItemReservations({ workspaceId: req.workspace!.id, tenantId, externalServiceIds: [provisionalKey] }).catch(() => {});
      return notCreated(500, { message: "The task was not created in ServiceTitan. Please try again." });
    }
    if (!reservationAttempt.acquired) {
      await releaseManagedItemReservations({ workspaceId: req.workspace!.id, tenantId, externalServiceIds: [provisionalKey] });
      return notCreated(409, {
        message:
          reservationAttempt.conflict.status === "ambiguous_reconciliation_required"
            ? "A prior ServiceTitan mutation for this tenant ended in an ambiguous state and requires reconciliation before creating new tasks."
            : `Another ServiceTitan operation (${reservationAttempt.conflict.operationType}) is currently active for this tenant. Wait for it to finish before creating a new task.`,
        conflict: reservationAttempt.conflict,
      });
    }
    const { externalTenantKey, ownerToken } = reservationAttempt.reservation;
    let service: { id: number };
    let api: ServiceTitanAPI | undefined;
    let refusal: ExecutionRefusal | null = null;
    let stage: "before_write" | "before_write_retry" = "before_write";
    // What was authorized when the request arrived. Checked again immediately before every send.
    let target: ApprovedTarget | undefined;
    try {
      if (!(await verifyExternalTenantReservation(externalTenantKey, ownerToken))) {
        await releaseManagedItemReservations({ workspaceId: req.workspace!.id, tenantId, externalServiceIds: [provisionalKey] });
        return notCreated(409, { message: "External tenant reservation ownership was lost before dispatch." });
      }
      const { workspaceId, subscriptionExemption } = submissionContext(req, tenant);
      target = {
        workspaceId, subscriptionExemption, ...resolveServiceTitanDestination(tenant),
        initiatingUserId: req.user!.id, tenantRecordId: tenant.id, externalTenantId: tenant.tenantId,
      };
      const approved = { target, provisionalItemId: provisionalKey, hold: { externalTenantKey, ownerToken } };
      api = new ServiceTitanAPI(tenant, {
        beforeWrite: async (resend) => {
          if (resend) stage = "before_write_retry";
          return (refusal ??= await authorizeCreation(approved));
        },
      });
      service = await api.createService(validatedBody);
    } catch (err: any) {
      // Unknown unless the client can show that nothing sent could have been applied.
      const unknown = api !== undefined && !err.notApplied;
      console.error(`[CreateService] Error creating service:`, err.message);
      // Each step on its own: a failure here must not hide what happened in ServiceTitan.
      const settle = async (work: () => Promise<unknown>) => {
        try { await work(); } catch (failure: any) { console.error(`[CreateService] Cleanup failed for tenant ${tenantId}:`, failure.message); }
      };
      if (unknown) {
        await settle(() => markManagedItemAmbiguous({ workspaceId: req.workspace!.id, tenantId, externalServiceId: provisionalKey }));
        await settle(() => markExternalTenantReservationAmbiguous(externalTenantKey, ownerToken, `Ambiguous createService outcome: ${err.message}`));
        return res.status(502).json({
          outcome: "unknown",
          code: "creation_outcome_unknown",
          message: `ServiceTitan did not confirm whether task "${validatedBody.code}" was created. Check ServiceTitan for this code before doing anything else, and do not submit it again until you have.`,
        });
      }
      await settle(() => releaseManagedItemReservations({ workspaceId: req.workspace!.id, tenantId, externalServiceIds: [provisionalKey] }));
      await settle(() => releaseExternalTenantReservation(externalTenantKey, ownerToken));
      const stopped = refusal as ExecutionRefusal | null;
      if (stopped) {
        await auditRefusal("push.execution_refused", stopped, {
          stage, historyId: null, workspaceId: req.workspace!.id, tenantRecordId: tenantId,
          userId: req.user!.id, operation: "create_service",
        });
        return notCreated(["destination_changed", "reservation_lost", "capacity_unavailable"].includes(stopped.code) ? 409 : 403,
          { code: stopped.code, message: `The task was not created in ServiceTitan. ${stopped.message}` });
      }
      return notCreated(500, { message: `The task was not created in ServiceTitan. ${err.message}` });
    }

    // The task now exists in ServiceTitan. A local failure from here on must never be reported as a failed
    // creation, or it would be created again. Each step is attempted on its own.
    const afterCreate = async (step: string, work: () => Promise<unknown>) => {
      try {
        await work();
        return true;
      } catch (err: any) {
        console.error(`[CreateService] Task created in ServiceTitan, but ${step} failed for tenant ${tenantId}:`, err.message);
        return false;
      }
    };
    const historyRecorded = await afterCreate("recording history", () => storage.createPushHistory({
      ...taskHistory,
      tenantId,
      status: "completed",
      completedAt: new Date(),
      categoryIds: "[]",
      laborHours: String(validatedBody.hours ?? 0),
      processedCount: 1,
      updatedCount: 1,
      pushedByUserId: req.user?.id ?? null,
      pushedByName: req.user?.name ?? null,
    }));
    await afterCreate("tracking the managed item", () => confirmManagedItemCreation({
      workspaceId: req.workspace!.id,
      tenantId,
      provisionalId: provisionalKey,
      externalServiceId: String(service.id),
    }));
    await afterCreate("releasing the tenant reservation", () => releaseExternalTenantReservation(externalTenantKey, ownerToken));
    res.status(201).json({ ...service, outcome: "created", historyRecorded, imageUploadToken: issueCreationGrant(target!, service.id) });
  });

  const uploadImageSchema = z.object({
    creationToken: z.unknown(),
    imageData: z.string().min(1, "Image data is required"),
    filename: z.string().min(1, "Filename is required"),
    mimeType: z.string().regex(/^image\//, "Must be an image MIME type"),
  });

  app.post("/api/servicetitan/:tenantId/services/:serviceId/image", requirePushAccess, async (req, res) => {
    const notAttached = (status: number, body: object) => res.status(status).json({ outcome: "not_attached", ...body });
    if (!isPushPermissionAllowed(req.user?.role, req.user?.pushPermission, "add_new")) {
      return notAttached(403, { message: "You don't have permission to add ServiceTitan service images." });
    }
    const tenantId = Number(req.params.tenantId);
    const serviceId = Number(req.params.serviceId);
    if (isNaN(tenantId) || isNaN(serviceId)) {
      return notAttached(400, { message: "Invalid ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return notAttached(404, { message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return notAttached(403, { message: "You don't have access to this tenant" });
    }
    const parsed = uploadImageSchema.safeParse(req.body);
    if (!parsed.success) {
      return notAttached(400, { message: parsed.error.errors[0].message, field: parsed.error.errors[0].path.join('.') });
    }
    const { imageData, filename, mimeType, creationToken } = parsed.data;
    // A service ID from the browser proves nothing: only the creation this server confirmed for this user does.
    const grant = readCreationGrant(creationToken);
    if (!grant || grant.serviceId !== serviceId || grant.tenantRecordId !== tenantId
      || grant.workspaceId !== req.workspace!.id || grant.initiatingUserId !== req.user!.id) {
      return notAttached(403, {
        code: "creation_not_verified",
        message: "The image was not uploaded. Images can be attached here only to a task you have just created. Add it in ServiceTitan.",
      });
    }

    let hold: { externalTenantKey: string; ownerToken: string } | undefined;
    let api: ServiceTitanAPI | undefined;
    let refusal: ExecutionRefusal | null = null;
    let stage: "before_write" | "before_write_retry" = "before_write";
    // Sent only once the hold is released, so the answer never races the next request.
    let reply: () => unknown;
    try {
      const attempt = await acquireExternalTenantReservation({
        externalTenantId: grant.externalTenantId,
        environment: (tenant as any).isIntegration ? "integration" : "production",
        operationType: "create_service",
        operationId: `image-${tenantId}-${serviceId}`,
        workspaceId: req.workspace!.id,
        tenantDbId: tenantId,
        initiatedByUserId: req.user!.id,
      });
      if (!attempt.acquired) {
        return notAttached(409, { message: "The image was not uploaded: another ServiceTitan operation holds this tenant. Add it in ServiceTitan." });
      }
      const { externalTenantKey, ownerToken } = attempt.reservation;
      hold = { externalTenantKey, ownerToken };
      api = new ServiceTitanAPI(tenant, {
        beforeWrite: async (resend) => {
          if (resend) stage = "before_write_retry";
          return (refusal ??= await authorizeImage(grant, hold!));
        },
      });
      await api.uploadServiceImage(serviceId, Buffer.from(imageData, 'base64'), filename, mimeType);
      reply = () => res.json({ outcome: "attached" });
    } catch (err: any) {
      console.error(`[UploadImage] Error uploading image:`, err.message);
      // Unknown only if something that could change the service may have been applied.
      const unknown = api !== undefined && !err.notApplied;
      const stopped = refusal as ExecutionRefusal | null;
      if (stopped) {
        await auditRefusal("push.execution_refused", stopped, {
          stage, historyId: null, workspaceId: req.workspace!.id, tenantRecordId: tenantId,
          userId: req.user!.id, operation: "attach_image",
        });
      }
      reply = unknown
        ? () => res.status(502).json({
          outcome: "unknown", code: stopped?.code,
          message: "ServiceTitan did not confirm whether the image was attached. Check the task in ServiceTitan.",
        })
        : () => notAttached(stopped ? 409 : 502, {
          code: stopped?.code,
          message: `The image was not attached. ${stopped ? `${stopped.message} ` : ""}Add it in ServiceTitan.`,
        });
    } finally {
      // Setting an image again is harmless, so an uncertain upload doesn't keep the tenant held.
      if (hold) await releaseExternalTenantReservation(hold.externalTenantKey, hold.ownerToken).catch(() => {});
    }
    reply();
  });

  // Diagnostic endpoint: Get single service details to see raw API response
  app.get("/api/servicetitan/:tenantId/service-debug/:serviceId", requireUserOrAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    const serviceId = Number(req.params.serviceId);
    if (isNaN(tenantId) || isNaN(serviceId)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    try {
      const api = new ServiceTitanAPI(tenant);
      const service = await api.getServiceById(serviceId);
      console.log(`[ServiceDebug] Service ${serviceId} raw response:`, JSON.stringify(service, null, 2));
      res.json(service);
    } catch (err: any) {
      console.error(`[ServiceDebug] Error fetching service ${serviceId}:`, err.message);
      res.status(500).json({ message: err.message });
    }
  });

  // Diagnostic endpoint: Get single material details to verify cost lookup
  app.get("/api/servicetitan/:tenantId/material-debug/:materialId", requireUserOrAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    const materialId = Number(req.params.materialId);
    if (isNaN(tenantId) || isNaN(materialId)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    try {
      const api = new ServiceTitanAPI(tenant);
      const material = await api.getMaterialById(materialId);
      console.log(`[MaterialDebug] Material ${materialId} raw response:`, JSON.stringify(material, null, 2));
      res.json(material);
    } catch (err: any) {
      console.error(`[MaterialDebug] Error fetching material ${materialId}:`, err.message);
      res.status(500).json({ message: err.message });
    }
  });

  // Diagnostic endpoint: Calculate what push would do for a specific service
  app.get("/api/servicetitan/:tenantId/calculate-debug/:serviceId", requireUserOrAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    const serviceId = Number(req.params.serviceId);
    if (isNaN(tenantId) || isNaN(serviceId)) {
      return res.status(400).json({ message: "Invalid ID" });
    }
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    const settings = await storage.getSettings(req.workspace!.id);
    const targetMePercent = parseFloat(settings.targetMePercent);
    
    try {
      const api = new ServiceTitanAPI(tenant);
      
      // Fetch the specific service
      const service = await api.getServiceById(serviceId);
      
      // Fetch all materials and build cost map
      console.log(`[CalcDebug] Fetching all materials...`);
      const allMaterials = await api.getMaterials();
      const materialCostMap = new Map<number, number>();
      for (const mat of allMaterials) {
        materialCostMap.set(mat.id, mat.cost || 0);
      }
      console.log(`[CalcDebug] Built materials map with ${materialCostMap.size} entries`);
      
      // Fetch all equipment and build cost map
      console.log(`[CalcDebug] Fetching all equipment...`);
      const allEquipment = await api.getEquipment();
      const equipmentCostMap = new Map<number, number>();
      for (const equip of allEquipment) {
        equipmentCostMap.set(equip.id, equip.cost || 0);
      }
      console.log(`[CalcDebug] Built equipment map with ${equipmentCostMap.size} entries`);
      
      // Calculate materials cost
      let materialsCost = 0;
      const materialsBreakdown: any[] = [];
      if (service.serviceMaterials && service.serviceMaterials.length > 0) {
        for (const mat of service.serviceMaterials) {
          const cost = materialCostMap.get(mat.skuId) || 0;
          const lineCost = cost * (mat.quantity || 1);
          materialsCost += lineCost;
          materialsBreakdown.push({
            skuId: mat.skuId,
            quantity: mat.quantity,
            unitCost: cost,
            lineCost: lineCost,
            foundInMap: materialCostMap.has(mat.skuId)
          });
        }
      }
      
      // Calculate equipment cost
      let equipmentCost = 0;
      const equipmentBreakdown: any[] = [];
      if (service.serviceEquipment && service.serviceEquipment.length > 0) {
        for (const equip of service.serviceEquipment) {
          const cost = equipmentCostMap.get(equip.skuId) || 0;
          const lineCost = cost * (equip.quantity || 1);
          equipmentCost += lineCost;
          equipmentBreakdown.push({
            skuId: equip.skuId,
            quantity: equip.quantity,
            unitCost: cost,
            lineCost: lineCost,
            foundInMap: equipmentCostMap.has(equip.skuId)
          });
        }
      }
      
      const totalMeCost = materialsCost + equipmentCost;
      const calculatedPrice = totalMeCost > 0 ? totalMeCost / (targetMePercent / 100) : 0;
      const roundedPrice = Math.ceil(calculatedPrice);
      
      const result = {
        serviceId: service.id,
        serviceName: service.displayName,
        currentPrice: service.price,
        currentCost: service.cost,
        targetMePercent,
        materialsCount: service.serviceMaterials?.length || 0,
        equipmentCount: service.serviceEquipment?.length || 0,
        materialsCost: Math.round(materialsCost * 100) / 100,
        equipmentCost: Math.round(equipmentCost * 100) / 100,
        totalMeCost: Math.round(totalMeCost * 100) / 100,
        calculatedPrice: Math.round(calculatedPrice * 100) / 100,
        roundedPrice,
        wouldUpdate: totalMeCost > 0 && roundedPrice !== service.price,
        materialsBreakdown,
        equipmentBreakdown,
        materialMapSize: materialCostMap.size,
        equipmentMapSize: equipmentCostMap.size
      };
      
      console.log(`[CalcDebug] Calculation result:`, JSON.stringify(result, null, 2));
      res.json(result);
    } catch (err: any) {
      console.error(`[CalcDebug] Error:`, err.message);
      res.status(500).json({ message: err.message });
    }
  });

  // SSE endpoint for push progress updates
  app.get("/api/servicetitan/:tenantId/push/progress", requirePushAccess, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Tell the browser to wait 3 seconds before reconnecting after a drop
    res.write('retry: 3000\n\n');
    res.flushHeaders();

    // Send current progress immediately so a reconnecting client is up to date
    const currentProgress = pushProgressEmitter.getProgress(tenantId);
    if (currentProgress) {
      res.write(`data: ${JSON.stringify(currentProgress)}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ stage: 'connected', message: 'Connected to progress stream', current: 0, total: 0, percent: 0 })}\n\n`);
    }

    let listenerRemoved = false;

    // Heartbeat comment every 25 seconds keeps the connection alive through proxies
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, 25000);
    
    // Cleanup helper to ensure we only remove once
    const cleanup = () => {
      if (!listenerRemoved) {
        listenerRemoved = true;
        clearInterval(heartbeat);
        pushProgressEmitter.off('progress', onProgress);
      }
    };

    // Listen for progress events
    const onProgress = (progressTenantId: number, progress: any) => {
      if (progressTenantId === tenantId) {
        res.write(`data: ${JSON.stringify(progress)}\n\n`);
        
        // Close connection when complete or error
        if (progress.stage === 'complete' || progress.stage === 'error') {
          cleanup(); // Remove listener before ending response
          setTimeout(() => {
            res.end();
          }, 100);
        }
      }
    };

    pushProgressEmitter.on('progress', onProgress);

    // Clean up on client disconnect or response finish
    req.on('close', cleanup);
    res.on('finish', cleanup);
  });

  // Get push queue status (admin-only — workspace-scoped durable queue state)
  app.get("/api/servicetitan/push-queue/status", requireAdmin, async (req, res) => {
    try {
      const status = await pushQueue.getDurableQueueStatus(req.workspace!.id);
      res.json(status);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Push M&E calculations to ServiceTitan (durable PostgreSQL-backed queue)
  app.post("/api/servicetitan/:tenantId/push", requireUserOrAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }
    
    const { 
      categoryIds: requestedCategoryIds,
      calculationMode: clientCalculationMode,
      targetMePercent,
      targetGmPercent: clientTargetGmPercent,
      roundUp,
      salesTaxPercent: clientSalesTaxPercent,
      laborMode: clientLaborMode,
      laborPercent: clientLaborPercent,
      laborHourlyRate: clientLaborHourlyRate,
      numTechs: clientNumTechs,
      laborBurdenPercent: clientLaborBurdenPercent,
      commissionPercent: clientCommissionPercent,
      commissionBurdenPercent: clientCommissionBurdenPercent,
      financingFeePercent: clientFinancingFeePercent,
      skipZeroEquipment: clientSkipZeroEquipment,
      zeroEquipmentSetZeroPrice: clientZeroEquipmentSetZeroPrice,
      concurrency: clientConcurrency,
      adaptiveConcurrency: clientAdaptiveConcurrency,
    } = req.body;
    const calculationMode = clientCalculationMode === undefined ? "me" : clientCalculationMode;
    const skipZeroEquipment = Boolean(clientSkipZeroEquipment);
    const zeroEquipmentSetZeroPrice = Boolean(clientZeroEquipmentSetZeroPrice);
    
    const categoryIds = parseCategorySelection(requestedCategoryIds);
    if (!categoryIds) {
      return res.status(400).json({ message: "No categories selected, or the selection is not a list of category IDs" });
    }
    const targetGmPercent = typeof clientTargetGmPercent === 'number' ? clientTargetGmPercent : undefined;
    const shouldRoundUp = Boolean(roundUp);

    const wsSettings = await storage.getSettings(req.workspace!.id);
    // SEC-02: Enforce company minimum GM server-side for non-manager / non-admin users in GM mode
    if (calculationMode === "gm" && req.user!.role !== "admin" && req.user!.role !== "manager") {
      const minGm = parseFloat(wsSettings.grossMarginMinPercent || "0") || 0;
      if (minGm > 0 && (targetGmPercent === undefined || targetGmPercent < minGm - 1e-6)) {
        return res.status(400).json({ message: `Target gross margin cannot be below your company's minimum of ${minGm}%.` });
      }
    }
    // Prepare push parameters (resolve tenant location tax rate when caller does not specify an override)
    const salesTaxPercent = clientSalesTaxPercent ?? (await resolveTenantEffectiveTaxPercent(req.workspace!.id, tenantId, wsSettings.salesTaxPercent));
    const laborMode = clientLaborMode || 'percent';
    const laborPercent = clientLaborPercent ?? 7;
    const laborHourlyRate = clientLaborHourlyRate ?? 125;
    const numTechs = (typeof clientNumTechs === 'number' && clientNumTechs >= 1) ? clientNumTechs : 1;
    const laborBurdenPercent = clientLaborBurdenPercent ?? 20;
    const commissionPercent = clientCommissionPercent ?? 10;
    const commissionBurdenPercent = clientCommissionBurdenPercent ?? 20;
    const financingFeePercent = clientFinancingFeePercent ?? 6;
    const additionalCostPolicy = wsSettings.additionalCostPolicy ?? "pass_through";
    const financingRecoveryPolicy = wsSettings.financingRecoveryPolicy ?? "legacy";
    const financingReportingPolicy = wsSettings.financingReportingPolicy ?? "legacy";

    const validation = validateSystemPricingConfig({
      calculationMode,
      targetMePercent,
      targetGmPercent,
      salesTaxPercent,
      laborMode,
      laborHourlyRate,
      laborPercent,
      numTechs,
      laborBurdenPercent,
      commissionPercent,
      commissionBurdenPercent,
      financingFeePercent,
      financingRecoveryPolicy,
      financingReportingPolicy,
    });
    if (!validation.valid) {
      return res.status(400).json({ message: validation.errors[0], errors: validation.errors });
    }
    
    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    if (req.user?.role !== "admin" && (req.user?.pushPermission === "add_new_only" || req.user?.pushPermission === "none")) {
      return res.status(403).json({ message: "You don't have permission to reprice the pricebook" });
    }

    if (!req.entitlements?.administratorExempt && req.entitlements?.features?.bulkRepricing === false) {
      return res.status(403).json({
        code: "plan_entitlement_required",
        message: "Bulk pricebook repricing requires Growth, Multi-Location / Pro, or Enterprise. Single-item ServiceTitan creation and Saved Quotes remain available on Starter.",
      });
    }

    // Phase 4: When System bulk push uses hourly labor, resolve technician compensation via the 4-tier hierarchy.
    let sysHighestTechRate: number | undefined;
    let sysCompSource = "unavailable";
    if (laborMode === "hours") {
      const wsSettingsForSys = await storage.getSettings(req.workspace!.id);
      const cachedSysTech = getCachedTechRate(tenantId, {
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        clientId: tenant.clientId,
        clientSecret: tenant.clientSecret,
        appKey: tenant.appKey,
      });
      const storedSysTech = !cachedSysTech ? await storage.getTenantLaborRate(req.workspace!.id, tenantId) : null;
      const stSysRate =
        cachedSysTech && cachedSysTech.rate > 0
          ? cachedSysTech.rate
          : storedSysTech && Number(storedSysTech.rate) > 0
            ? Number(storedSysTech.rate)
            : undefined;
      const tenantSysFallback =
        tenant.manualTechRateFallback != null && Number(tenant.manualTechRateFallback) > 0
          ? Number(tenant.manualTechRateFallback)
          : undefined;
      const canTempSysManual = Boolean(wsSettingsForSys.allowManualTechRateOverride || req.user!.role === "admin");
      const rawClientSysTech = Number(req.body?.highestTechRate);
      const clientSysTech =
        canTempSysManual && Number.isFinite(rawClientSysTech) && rawClientSysTech > 0 ? rawClientSysTech : undefined;

      if (stSysRate !== undefined) {
        sysHighestTechRate = stSysRate;
        sysCompSource = "servicetitan";
      } else if (tenantSysFallback !== undefined) {
        sysHighestTechRate = tenantSysFallback;
        sysCompSource = "tenant_manual_fallback";
      } else if (clientSysTech !== undefined) {
        sysHighestTechRate = clientSysTech;
        sysCompSource = "temporary_manual_input";
      } else {
        return res.status(400).json({
          message: "A valid hourly technician pay rate is required for hourly System repricing. Update ServiceTitan technician compensation, configure an admin manual fallback for this tenant, or enter an authorized manual rate.",
        });
      }
    }

    const storedTargetPercent = calculationMode === "gm" ? targetGmPercent! : targetMePercent;
    const jobParams: PersistedJobParams = {
      formulaVersion: PRICING_FORMULA_VERSION,
      workflowType: "update_system",
      calculationMode,
      targetMePercent: calculationMode === "me" ? targetMePercent : undefined,
      targetGmPercent: calculationMode === "gm" ? targetGmPercent : undefined,
      highestTechRate: sysHighestTechRate,
      resolvedTechRate: sysHighestTechRate,
      compensationSource: sysCompSource,
      laborMode,
      laborHourlyRate,
      laborPercent,
      numTechs,
      laborBurdenPercent,
      commissionPercent,
      commissionBurdenPercent,
      financingFeePercent,
      salesTaxPercent,
      roundUp: shouldRoundUp,
      skipZeroEquipment,
      zeroEquipmentSetZeroPrice,
      additionalCostPolicy,
      financingRecoveryPolicy,
      financingReportingPolicy,
      concurrency: clientConcurrency !== undefined ? resolveUpdateConcurrency(Number(clientConcurrency)) : undefined,
      adaptiveConcurrency: clientAdaptiveConcurrency !== undefined ? Boolean(clientAdaptiveConcurrency) : true,
    };

    // Always persist the job durably as 'pending' first so atomic claiming handles
    // deployment-wide concurrency, per-tenant exclusivity, and fair workspace scheduling.
    const queued = await queueAuthorizedPush({
      tenantId,
      status: 'pending',
      pushType: 'update',
      categoryIds: JSON.stringify(categoryIds),
      targetMePercent: storedTargetPercent.toString(),
      salesTaxPercent: salesTaxPercent.toString(),
      laborMode,
      laborHourlyRate: laborHourlyRate.toString(),
      laborPercent: laborPercent.toString(),
      laborBurdenPercent: laborBurdenPercent.toString(),
      commissionPercent: commissionPercent.toString(),
      commissionBurdenPercent: commissionBurdenPercent.toString(),
      financingFeePercent: financingFeePercent.toString(),
      roundUp: shouldRoundUp,
      skipZeroEquipment,
      jobParams: JSON.stringify(jobParams),
      pushedByUserId: req.user?.id ?? null,
      pushedByName: req.user?.name ?? null,
    }, submissionContext(req, tenant));
    if (queued.refusal) {
      return res.status(queued.refusal.status).json({ code: queued.refusal.code, message: queued.refusal.message });
    }
    const { historyId } = queued;

    // Trigger durable worker claim immediately
    await pushQueue.triggerDrain();

    const pos = await pushQueue.getDurableQueuePosition(historyId);
    const statusAfter = await pushQueue.getDurableQueueStatus(req.workspace!.id);
    if (pos.position > 0) {
      const queueMsg = pos.lane === 'tenant'
        ? `Push queued at position ${pos.position} for this tenant. Will start automatically when the current push completes.`
        : `Push queued at position ${pos.position}. Will auto-start when a global slot opens.`;
      return res.status(202).json({
        message: queueMsg,
        queued: true,
        historyId,
        queuePosition: pos.position,
        activeCount: statusAfter.deploymentActiveCount,
        maxConcurrent: MAX_CONCURRENT_PUSHES,
      });
    }

    return res.json({
      message: "Push started",
      historyId,
      queued: false,
    });
  });

  // Update Repairs Push — uses Repair Calculator formula (durable PostgreSQL-backed queue)
  app.post("/api/servicetitan/:tenantId/push-repair", requireUserOrAdmin, async (req, res) => {
    const tenantId = Number(req.params.tenantId);
    if (isNaN(tenantId)) {
      return res.status(400).json({ message: "Invalid tenant ID" });
    }

    const {
      categoryIds: requestedCategoryIds,
      calculationMode: clientCalculationMode,
      materialMarkupPercent,
      targetGmPercent: clientTargetGmPercent,
      highestTechRate: clientHighestTechRate,
      salesTaxPercent: clientSalesTaxPercent,
      laborMode: clientLaborMode,
      afterHours: clientAfterHours,
      laborHourlyRate: clientLaborHourlyRate,
      numTechs: clientRepairNumTechs,
      laborBurdenPercent: clientLaborBurdenPercent,
      commissionPercent: clientCommissionPercent,
      commissionBurdenPercent: clientCommissionBurdenPercent,
      financingFeePercent: clientFinancingFeePercent,
      roundUp,
      skipNoMaterials: clientSkipNoMaterials,
      concurrency: clientConcurrency,
      adaptiveConcurrency: clientAdaptiveConcurrency,
    } = req.body;
    const calculationMode = clientCalculationMode === undefined ? "markup" : clientCalculationMode;
    const afterHours = Boolean(clientAfterHours);

    const categoryIds = parseCategorySelection(requestedCategoryIds);
    if (!categoryIds) {
      return res.status(400).json({ message: "No categories selected, or the selection is not a list of category IDs" });
    }
    const targetGmPercent = typeof clientTargetGmPercent === 'number' ? clientTargetGmPercent : undefined;

    const tenant = await storage.getTenantWithCredentials(tenantId, req.workspace!.id);
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }
    if (!(await canAccessTenant(req, tenantId))) {
      return res.status(403).json({ message: "You don't have access to this tenant" });
    }
    if (req.user?.role !== "admin" && (req.user?.pushPermission === "add_new_only" || req.user?.pushPermission === "none")) {
      return res.status(403).json({ message: "You don't have permission to reprice the pricebook" });
    }

    const wsSettings = await storage.getSettings(req.workspace!.id);
    // SEC-02: Enforce company minimum GM server-side for non-manager / non-admin users in GM mode
    if (calculationMode === "gm" && req.user!.role !== "admin" && req.user!.role !== "manager") {
      const minGm = parseFloat(wsSettings.grossMarginMinPercent || "0") || 0;
      if (minGm > 0 && (targetGmPercent === undefined || targetGmPercent < minGm - 1e-6)) {
        return res.status(400).json({ message: `Target gross margin cannot be below your company's minimum of ${minGm}%.` });
      }
    }
    const financingRecoveryPolicy = wsSettings.financingRecoveryPolicy ?? "legacy";
    const financingReportingPolicy = wsSettings.financingReportingPolicy ?? "legacy";

    const salesTaxPercent = clientSalesTaxPercent ?? (await resolveTenantEffectiveTaxPercent(req.workspace!.id, tenantId, wsSettings.salesTaxPercent));
    const laborMode = clientLaborMode || 'hours';
    const laborHourlyRate = clientLaborHourlyRate ?? 125;
    const repairNumTechs = (typeof clientRepairNumTechs === 'number' && clientRepairNumTechs >= 1) ? clientRepairNumTechs : 1;
    const laborBurdenPercent = clientLaborBurdenPercent ?? 20;
    const commissionPercent = clientCommissionPercent ?? 10;
    const commissionBurdenPercent = clientCommissionBurdenPercent ?? laborBurdenPercent;
    const financingFeePercent = clientFinancingFeePercent ?? 4;
    const shouldRoundUp = Boolean(roundUp);
    const skipNoMaterials = Boolean(clientSkipNoMaterials);

    if (!req.entitlements?.administratorExempt && req.entitlements?.features?.bulkRepricing === false) {
      return res.status(403).json({
        code: "plan_entitlement_required",
        message: "Bulk repair pricebook repricing requires Growth, Multi-Location / Pro, or Enterprise. Single-item ServiceTitan creation and Saved Quotes remain available on Starter.",
      });
    }
    // Resolve and lock technician pay rate at submission time following the 4-tier Compensation Resolution Hierarchy.
    // Never silently substitute the customer labor billing rate for technician hourly compensation.
    const cachedTech = getCachedTechRate(tenantId, {
      workspaceId: tenant.workspaceId,
      tenantId: tenant.tenantId,
      clientId: tenant.clientId,
      clientSecret: tenant.clientSecret,
      appKey: tenant.appKey,
    });
    const storedTech = !cachedTech ? await storage.getTenantLaborRate(req.workspace!.id, tenantId) : null;
    const stRate =
      cachedTech && cachedTech.rate > 0
        ? cachedTech.rate
        : storedTech && Number(storedTech.rate) > 0
          ? Number(storedTech.rate)
          : undefined;
    const tenantManualFallback =
      tenant.manualTechRateFallback != null && Number(tenant.manualTechRateFallback) > 0
        ? Number(tenant.manualTechRateFallback)
        : undefined;
    const canUseTemporaryManual = Boolean(wsSettings.allowManualTechRateOverride || req.user!.role === "admin");
    const explicitManualRate =
      canUseTemporaryManual &&
      typeof clientHighestTechRate === "number" &&
      Number.isFinite(clientHighestTechRate) &&
      clientHighestTechRate > 0
        ? clientHighestTechRate
        : undefined;

    let highestTechRate: number | undefined;
    let compensationSource: string = "unavailable";
    if (stRate !== undefined) {
      highestTechRate = stRate;
      compensationSource = "servicetitan";
    } else if (tenantManualFallback !== undefined) {
      highestTechRate = tenantManualFallback;
      compensationSource = "tenant_manual_fallback";
    } else if (explicitManualRate !== undefined) {
      highestTechRate = explicitManualRate;
      compensationSource = "temporary_manual_input";
    }
    const resolvedTechRate = highestTechRate;
    const isHourlyRepairPush = laborMode === "hours" || laborMode === "dollars";
    if (isHourlyRepairPush && (resolvedTechRate === undefined || resolvedTechRate <= 0)) {
      return res.status(400).json({
        message: "A valid hourly technician pay rate is required for hourly repair pricing. Update ServiceTitan technician compensation, configure an admin manual fallback for this tenant, or enter an authorized manual rate.",
      });
    }

    const validation = validateRepairPricingConfig({
      calculationMode,
      materialMarkupPercent,
      targetGmPercent,
      salesTaxPercent,
      laborMode,
      laborHourlyRate,
      highestTechRate: resolvedTechRate,
      numTechs: repairNumTechs,
      laborBurdenPercent,
      commissionPercent,
      financingFeePercent,
      financingRecoveryPolicy,
      financingReportingPolicy,
    });
    if (!validation.valid) {
      return res.status(400).json({ message: validation.errors[0], errors: validation.errors });
    }

    const storedTargetPercent = calculationMode === "gm" ? targetGmPercent! : materialMarkupPercent;
    const jobParams: PersistedJobParams = {
      formulaVersion: PRICING_FORMULA_VERSION,
      workflowType: "update_repair",
      calculationMode,
      materialMarkupPercent: calculationMode === "markup" ? materialMarkupPercent : undefined,
      targetGmPercent: calculationMode === "gm" ? targetGmPercent : undefined,
      resolvedTechRate,
      highestTechRate,
      compensationSource,
      laborMode,
      laborHourlyRate,
      numTechs: repairNumTechs,
      laborBurdenPercent,
      commissionPercent,
      commissionBurdenPercent,
      financingFeePercent,
      salesTaxPercent,
      roundUp: shouldRoundUp,
      skipZeroEquipment: skipNoMaterials,
      skipNoMaterials,
      zeroEquipmentSetZeroPrice: false,
      afterHours,
      afterHoursPricingMultiplier: afterHours ? (tenant.afterHoursMultiplier ?? 1.5) : 1,
      afterHoursTechPayMultiplier: afterHours ? ((tenant as any).afterHoursTechPayMultiplier ?? 1.5) : 1,
      financingRecoveryPolicy,
      financingReportingPolicy,
      concurrency: clientConcurrency !== undefined ? resolveUpdateConcurrency(Number(clientConcurrency)) : undefined,
      adaptiveConcurrency: clientAdaptiveConcurrency !== undefined ? Boolean(clientAdaptiveConcurrency) : true,
    };

    const queued = await queueAuthorizedPush({
      tenantId,
      status: 'pending',
      pushType: 'update_repair',
      categoryIds: JSON.stringify(categoryIds),
      targetMePercent: storedTargetPercent.toString(),
      salesTaxPercent: salesTaxPercent.toString(),
      laborMode,
      laborHourlyRate: laborHourlyRate.toString(),
      laborPercent: '0',
      laborBurdenPercent: laborBurdenPercent.toString(),
      commissionPercent: commissionPercent.toString(),
      commissionBurdenPercent: commissionBurdenPercent.toString(),
      financingFeePercent: financingFeePercent.toString(),
      roundUp: shouldRoundUp,
      skipZeroEquipment: skipNoMaterials,
      jobParams: JSON.stringify(jobParams),
      pushedByUserId: req.user?.id ?? null,
      pushedByName: req.user?.name ?? null,
    }, submissionContext(req, tenant));
    if (queued.refusal) {
      return res.status(queued.refusal.status).json({ code: queued.refusal.code, message: queued.refusal.message });
    }
    const { historyId } = queued;

    await pushQueue.triggerDrain();

    const pos = await pushQueue.getDurableQueuePosition(historyId);
    const statusAfter = await pushQueue.getDurableQueueStatus(req.workspace!.id);
    if (pos.position > 0) {
      const queueMsg = pos.lane === 'tenant'
        ? `Repair push queued at position ${pos.position} for this tenant.`
        : `Repair push queued at position ${pos.position}.`;
      return res.status(202).json({
        message: queueMsg,
        queued: true,
        historyId,
        queuePosition: pos.position,
        activeCount: statusAfter.deploymentActiveCount,
        maxConcurrent: MAX_CONCURRENT_PUSHES,
      });
    }

    return res.json({ message: "Repair push started", historyId, queued: false });
  });

  // Push History API endpoints
  app.get("/api/push-history", requirePushAccess, async (req, res) => {
    try {
      const tenantId = req.query.tenantId ? Number(req.query.tenantId) : undefined;
      if (tenantId !== undefined && (!Number.isInteger(tenantId) || !(await canAccessTenant(req, tenantId)))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      const history = await storage.getPushHistory(tenantId, req.workspace!.id);
      if (req.user!.role === "admin") {
        return res.json((await describeHistory(history, allowedHistoryActions(req))).map(withoutSnapshot));
      }
      const assigned = await storage.getUserTenantIds(req.user!.id, req.workspace!.id);
      res.json((await describeHistory(history.filter((h) => assigned.includes(h.tenantId)), allowedHistoryActions(req))).map(withoutSnapshot));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/push-history/:id", requirePushAccess, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }
      const item = await storage.getPushHistoryItem(id);
      if (!item) {
        return res.status(404).json({ message: "Push history item not found" });
      }
      if (!(await canAccessTenant(req, item.tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      res.json(withoutSnapshot(item));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.delete("/api/push-history/:id", requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }
      const existing = await storage.getPushHistoryItem(id);
      if (!existing) return res.status(404).json({ message: "Push history item not found" });
      if (!(await canAccessTenant(req, existing.tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      const { refusal } = await deleteRecord(id, req.workspace!.id, req.user!.id);
      if (refusal) return res.status(refusal.status).json({ code: "push_record_not_eligible", message: refusal.message });
      res.status(204).send();
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Get live queue position for a specific push history entry
  app.get("/api/push-history/:historyId/queue-position", requirePushAccess, async (req, res) => {
    try {
      const historyId = Number(req.params.historyId);
      if (isNaN(historyId)) {
        return res.status(400).json({ message: "Invalid history ID" });
      }
      const item = await storage.getPushHistoryItem(historyId);
      if (!item) {
        return res.status(404).json({ message: "History item not found" });
      }
      if (!(await canAccessTenant(req, item.tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      const { position, laneLength } = await pushQueue.getDurableQueuePosition(historyId);
      res.json({ position, queueLength: laneLength });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Get pending pushes for a tenant (queue)
  app.get("/api/servicetitan/:tenantId/push-queue", requirePushAccess, async (req, res) => {
    try {
      const tenantId = Number(req.params.tenantId);
      if (isNaN(tenantId)) {
        return res.status(400).json({ message: "Invalid tenant ID" });
      }
      if (!(await canAccessTenant(req, tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      const pending = await storage.getPendingPushes(tenantId);
      res.json(pending.map(withoutSnapshot));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Cancel an in-progress push (durable across autoscale instances + immediate local signal)
  app.post("/api/servicetitan/:tenantId/push/cancel", requireUserOrAdmin, async (req, res) => {
    try {
      const tenantId = Number(req.params.tenantId);
      if (isNaN(tenantId)) {
        return res.status(400).json({ message: "Invalid tenant ID" });
      }
      if (!(await canAccessTenant(req, tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      if (!isPushPermissionAllowed(req.user?.role, req.user?.pushPermission, "cancel")) {
        return res.status(403).json({ message: "You don't have permission to cancel repricing pushes" });
      }
      
      if (!(await cancelRunning(tenantId, req.workspace!.id, req.user!.id))) {
        return res.status(409).json({ message: "There is no running push to cancel for this tenant." });
      }
      pushProgressEmitter.requestCancel(tenantId);
      console.log(`[Push] Durable cancellation requested for tenant ${tenantId}`);
      
      res.json({ success: true, message: "Cancellation requested" });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Cancel a queued (pending, not-yet-started) push
  app.post("/api/push-history/:id/cancel-queued", requireUserOrAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }
      const item = await storage.getPushHistoryItem(id);
      if (!item) {
        return res.status(404).json({ message: "Push history item not found" });
      }
      if (!(await canAccessTenant(req, item.tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      if (!isPushPermissionAllowed(req.user?.role, req.user?.pushPermission, "cancel")) {
        return res.status(403).json({ message: "You don't have permission to cancel repricing pushes" });
      }
      if (item.status !== 'pending') {
        return res.status(400).json({ message: "Only pending (queued) pushes can be cancelled this way." });
      }
      const cancelled = await cancelQueued(id, req.workspace!.id, req.user!.id);
      if (!cancelled) {
        return res.status(409).json({ message: "Push is no longer pending and could not be cancelled from the queue." });
      }
      console.log(`[Push] Cancelled queued push history ${id} for tenant ${item.tenantId}`);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Revert a completed/cancelled push using stored original values (conflict-aware, price-only)
  // Enforces approved revert permission matrix: allowed for both & reprice_only (and admins); denied for add_new_only & none.
  app.post("/api/push-history/:id/revert", requireUserOrAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }
      if (!isPushPermissionAllowed(req.user?.role, req.user?.pushPermission, "revert")) {
        return res.status(403).json({ message: "You don't have permission to revert pricebook pushes" });
      }
      if (!req.entitlements?.administratorExempt && req.entitlements?.features?.controlledRollback === false) {
        return res.status(403).json({
          code: "plan_entitlement_required",
          message: "Controlled pricebook rollback requires Growth, Multi-Location / Pro, or Enterprise.",
        });
      }
      
      const historyItem = await storage.getPushHistoryItem(id);
      if (!historyItem || historyItem.workspaceId !== req.workspace!.id) {
        return res.status(404).json({ message: "Push history item not found" });
      }
      
      if (!historyItem.originalValues) {
        return res.status(400).json({ message: "No original values stored for this push. Cannot revert." });
      }
      
      if (historyItem.status === 'reverted') {
        return res.status(400).json({ message: "This push has already been reverted." });
      }
      
      if (!(await canAccessTenant(req, historyItem.tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }

      const tenant = await storage.getTenantWithCredentials(historyItem.tenantId, req.workspace!.id);
      if (!tenant) {
        return res.status(404).json({ message: "Tenant not found" });
      }

      // Unreadable or incomplete originals are refused with an explanation when the reversal is claimed.
      if (historyItem.originalValues === "[]") {
        return res.status(400).json({ message: "No services to revert." });
      }

      const forceOverwrite = Boolean(req.body?.forceOverwrite);
      const authorizationReason =
        typeof req.body?.authorizationReason === "string" ? req.body.authorizationReason.trim() : null;

      if (forceOverwrite && !authorizationReason) {
        return res.status(400).json({
          message: "An explicit authorizationReason is required when forcing a conflicting revert.",
        });
      }

      const claim = await claimReversal(id, req.workspace!.id, req.user?.id ?? null);
      if (claim.refusal) {
        return res.status(claim.refusal.status).json({ code: "push_record_not_eligible", message: claim.refusal.message });
      }
      const claimed = claim.record;
      // The claim is kept once writes may have happened. Otherwise it is given back before the answer is
      // sent, so that an immediate second attempt is not refused.
      let claimSettled = false;
      const giveBack = async () => { await releaseReversal(id); claimSettled = true; };
      try {
      const reservationAttempt = await acquireExternalTenantReservation({
        externalTenantId: tenant.tenantId,
        environment: (tenant as any).isIntegration ? "integration" : "production",
        operationType: "revert_push",
        operationId: `revert-${id}`,
        workspaceId: req.workspace!.id,
        tenantDbId: historyItem.tenantId,
        initiatedByUserId: req.user?.id ?? null,
      });
      if (!reservationAttempt.acquired) {
        await giveBack();
        return res.status(409).json({
          message:
            reservationAttempt.conflict.status === "ambiguous_reconciliation_required"
              ? "A prior ServiceTitan mutation for this tenant ended in an ambiguous state and requires reconciliation before reverting."
              : `Another ServiceTitan operation (${reservationAttempt.conflict.operationType}) is currently active for this tenant. Wait for it to finish before reverting.`,
          conflict: reservationAttempt.conflict,
        });
      }
      const { externalTenantKey, ownerToken } = reservationAttempt.reservation;

      let result;
      try {
        if (!(await verifyExternalTenantReservation(externalTenantKey, ownerToken))) {
          await giveBack();
          return res.status(409).json({ message: "External tenant reservation ownership was lost before revert dispatch." });
        }
        claimSettled = true;
        result = await executePushRevert({
          historyItem: claimed,
          tenant,
          actorUserId: req.user?.id ?? null,
          actorName: req.user?.name ?? null,
          forceOverwrite,
          authorizationReason,
        });
        await releaseExternalTenantReservation(externalTenantKey, ownerToken);
      } catch (revertErr: any) {
        const classified = classifyError(revertErr);
        if (classified.isAmbiguous) {
          await markExternalTenantReservationAmbiguous(
            externalTenantKey,
            ownerToken,
            `Ambiguous revert outcome for push ${id}: ${revertErr.message}`,
          );
        } else {
          await releaseExternalTenantReservation(externalTenantKey, ownerToken);
          claimSettled = false;
        }
        throw revertErr;
      }

      const priorAudits: any[] = (() => {
        try {
          return claimed.revertAudit ? JSON.parse(claimed.revertAudit) : [];
        } catch {
          return [];
        }
      })();
      const updatedAudits = [...priorAudits, result.audit];

      if (result.status === "conflict_blocked") {
        await storage.updatePushHistory(id, {
          revertedAt: null,
          revertedByUserId: null,
          revertAudit: JSON.stringify(updatedAudits),
        });
        return res.status(409).json({
          code: "revert_conflict",
          message: `Detected ${result.conflicts.length} service(s) whose prices changed externally after this push. Explicit authorization (forceOverwrite + authorizationReason) is required to overwrite them.`,
          requiresExplicitAuthorization: true,
          conflicts: result.conflicts,
          total: result.total,
        });
      }

      await storage.updatePushHistory(id, {
        status: 'reverted',
        revertedAt: new Date(),
        revertedByUserId: req.user?.id ?? null,
        revertAudit: JSON.stringify(updatedAudits),
        errorMessages: result.errors.length > 0 ? JSON.stringify(result.errors) : null,
      });

      res.json({
        success: result.errors.length === 0,
        status: result.status,
        reverted: result.reverted,
        total: result.total,
        conflictsOverwritten: result.conflicts.length,
        errors: result.errors,
      });
      } finally {
        if (!claimSettled) await releaseReversal(id);
      }
    } catch (err: any) {
      console.error(`[Revert] Error: ${err.message}`);
      res.status(500).json({ message: err.message });
    }
  });

  // Retry a previous push with identical settings — creates a new durable pending history record
  app.post("/api/push-history/:id/retry", requireUserOrAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }

      const historyItem = await storage.getPushHistoryItem(id);
      if (!historyItem) {
        return res.status(404).json({ message: "Push history item not found" });
      }

      if (!(await canAccessTenant(req, historyItem.tenantId))) {
        return res.status(403).json({ message: "You don't have access to this tenant" });
      }
      if (req.user?.role !== "admin" && (req.user?.pushPermission === "add_new_only" || req.user?.pushPermission === "none")) {
        return res.status(403).json({ message: "You don't have permission to reprice the pricebook" });
      }
      const tenant = await storage.getTenantWithCredentials(historyItem.tenantId, req.workspace!.id);
      if (!tenant) {
        return res.status(404).json({ message: "Tenant not found" });
      }

      const buildRetry = (original: PushHistory): NewPushHistory => {
        const skipZeroEquipment = original.skipZeroEquipment ?? false;
        return {
          tenantId: original.tenantId,
          status: 'pending',
          pushType: original.pushType ?? 'update',
          categoryIds: JSON.stringify(JSON.parse(original.categoryIds)),
          targetMePercent: parseFloat(original.targetMePercent).toString(),
          salesTaxPercent: parseFloat(original.salesTaxPercent).toString(),
          laborMode: original.laborMode,
          laborHourlyRate: parseFloat(original.laborHourlyRate).toString(),
          laborPercent: parseFloat(original.laborPercent).toString(),
          laborBurdenPercent: parseFloat(original.laborBurdenPercent).toString(),
          commissionPercent: parseFloat(original.commissionPercent).toString(),
          commissionBurdenPercent: parseFloat(original.commissionBurdenPercent).toString(),
          financingFeePercent: parseFloat(original.financingFeePercent).toString(),
          roundUp: original.roundUp,
          skipZeroEquipment,
          jobParams: original.jobParams ?? JSON.stringify({
            skipZeroEquipment,
            skipNoMaterials: skipZeroEquipment,
            zeroEquipmentSetZeroPrice: false,
          }),
          pushedByUserId: req.user?.id ?? null,
          pushedByName: req.user?.name ?? null,
        };
      };
      // A retry is a new submission: current authority and destination, for the person retrying.
      let prepared: NewPushHistory | undefined;
      if (!heldOperations.retry && (historyItem.pushType === "update" || historyItem.pushType === "update_repair")) {
        const submission = await prepareSubmission(buildRetry(historyItem), submissionContext(req, tenant));
        if (submission.refusal) {
          return res.status(submission.refusal.status).json({ code: submission.refusal.code, message: submission.refusal.message });
        }
        prepared = submission.item;
      }

      const retry = await createRetry(id, req.workspace!.id, (original) => prepared ?? buildRetry(original));
      if (retry.refusal) {
        return res.status(retry.refusal.status).json({ code: "push_record_not_eligible", message: retry.refusal.message });
      }
      const newHistory = retry.created;

      await pushQueue.triggerDrain();
      const pos = await pushQueue.getDurableQueuePosition(newHistory.id);

      res.json({ historyId: newHistory.id, queued: pos.position > 0 });
    } catch (err: any) {
      console.error(`[Retry] Error: ${err.message}`);
      res.status(500).json({ message: err.message });
    }
  });

  return httpServer;
}
