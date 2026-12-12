import type { Express, Request } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { requireSuperAdmin } from "./platformSecurity";
import { scheduleNotification } from "./notificationService";

export const INQUIRY_STATUSES = [
  "new",
  "contacted",
  "qualified",
  "proposal_sent",
  "won",
  "lost",
] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

export const PARTNER_BASE_MONTHLY_CENTS = 39900;
export const PARTNER_CLIENT_TENANT_MONTHLY_CENTS = 7500;

export function computePartnerEstimateMonthlyCents(clientTenants: number): number {
  const safe = Math.max(0, Math.min(500, Math.floor(Number.isFinite(clientTenants) ? clientTenants : 0)));
  return PARTNER_BASE_MONTHLY_CENTS + safe * PARTNER_CLIENT_TENANT_MONTHLY_CENTS;
}

const baseInquiryFields = {
  firstName: z.string().trim().min(1, "First name is required").max(80),
  lastName: z.string().trim().min(1, "Last name is required").max(80),
  businessEmail: z.string().trim().email("Enter a valid business email address").max(160),
  requirements: z.string().trim().min(10, "Please describe your pricing and automation requirements (at least 10 characters)").max(2000),
  // Honeypot spam trap: real users leave this empty
  websiteTrap: z.string().max(200).optional().default(""),
};

export const enterpriseInquirySchema = z.object({
  ...baseInquiryFields,
  inquiryType: z.literal("enterprise"),
  companyName: z.string().trim().min(1, "Company name is required").max(140),
  jobTitle: z.string().trim().max(100).optional().default(""),
  tenantCountLabel: z.string().trim().min(1, "Select or enter your ServiceTitan tenant count").max(60),
  annualRevenueRange: z.string().trim().max(60).optional().default(""),
}).strict();

export const partnerInquirySchema = z.object({
  ...baseInquiryFields,
  inquiryType: z.literal("consultant_partner"),
  companyName: z.string().trim().min(1, "Consulting company name is required").max(140),
  companyWebsite: z.string().trim().max(200).optional().default(""),
  currentClientTenants: z.number().int().min(0).max(500),
  anticipatedClientTenants: z.number().int().min(0).max(500).nullable().optional().default(null),
}).strict();

export const foundingWaitlistSchema = z.object({
  firstName: z.string().trim().min(1, "First name is required").max(80),
  lastName: z.string().trim().min(1, "Last name is required").max(80),
  businessEmail: z.string().trim().email("Enter a valid business email address").max(160),
  companyName: z.string().trim().min(1, "Company name is required").max(140),
  jobTitle: z.string().trim().max(100).optional().default(""),
  tenantCountLabel: z.string().trim().min(1, "Select or enter your current ServiceTitan tenant count").max(60),
  interestedPlanId: z.enum(["starter", "growth", "pro"]),
  preferredInterval: z.enum(["monthly", "annual"]),
  additionalProTenants: z.number().int().min(0).max(50).optional().default(0),
  annualRevenueRange: z.string().trim().max(60).optional().default(""),
  requirements: z.string().trim().max(2000).optional().default(""),
  contactConsent: z.literal(true, { errorMap: () => ({ message: "Please confirm contact consent and privacy acknowledgment." }) }),
  websiteTrap: z.string().max(200).optional().default(""),
  inquiryType: z.literal("founding_customer"),
}).strict();

export const publicInquirySchema = z.discriminatedUnion("inquiryType", [
  enterpriseInquirySchema,
  partnerInquirySchema,
  foundingWaitlistSchema,
]);

// Simple in-memory sliding window rate limiter (5 submissions per 15 minutes per IP hash)
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_SUBMISSIONS = 5;
const ipSubmissionWindows = new Map<string, number[]>();

export function resetInquiryRateLimitsForTests() {
  ipSubmissionWindows.clear();
}

function hashValue(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

function checkRateLimit(ipHash: string, now = Date.now()): boolean {
  const recent = (ipSubmissionWindows.get(ipHash) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_SUBMISSIONS) {
    ipSubmissionWindows.set(ipHash, recent);
    return false;
  }
  recent.push(now);
  ipSubmissionWindows.set(ipHash, recent);
  return true;
}

export interface InquiryNotificationHook {
  notify: (payload: {
    inquiryId: number;
    inquiryType: "enterprise" | "consultant_partner" | "founding_customer";
    businessEmail: string;
    companyName: string;
  }) => Promise<{ delivered: boolean; mode: "mocked" | "suppressed" }>;
}

// Development-safe default: never sends real external sales/customer emails without explicit authorization
let notificationHook: InquiryNotificationHook = {
  async notify() {
    return { delivered: false, mode: "suppressed" };
  },
};

export function setInquiryNotificationHookForTests(hook: InquiryNotificationHook | null) {
  notificationHook = hook ?? {
    async notify() {
      return { delivered: false, mode: "suppressed" };
    },
  };
}

function clientIp(req: Request): string {
  const fwd = req.headers["x-forwarded-for"];
  const raw = typeof fwd === "string" ? fwd.split(",")[0].trim() : req.socket?.remoteAddress ?? "unknown";
  return raw || "unknown";
}

export function registerSalesInquiries(app: Express) {
  // Public signed-out inquiry capture (Enterprise & Consultant Partner)
  // NEVER creates accounts, grants permissions, activates subscriptions, or charges customers.
  app.post("/api/public/inquiries", async (req, res) => {
    try {
      const parsed = publicInquirySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          code: "invalid_inquiry",
          message: parsed.error.errors[0]?.message ?? "Please review the required inquiry fields.",
        });
      }
      const data = parsed.data;

      // Honeypot check: silently reject automated spam without creating records
      if (data.websiteTrap && data.websiteTrap.trim().length > 0) {
        return res.status(202).json({ accepted: true, message: "Thank you. Your inquiry has been received." });
      }

      const ipHash = hashValue(clientIp(req));
      if (!checkRateLimit(ipHash)) {
        return res.status(429).json({
          code: "rate_limited",
          message: "Too many inquiry submissions from this connection. Please wait a few minutes and try again.",
        });
      }

      const emailNorm = data.businessEmail.toLowerCase();
      const dedupHash = hashValue(`${data.inquiryType}|${emailNorm}|${data.companyName.toLowerCase()}`);

      // Duplicate submission protection within 15 minutes
      const { rows: dupRows } = await pool.query(
        `SELECT id, created_at FROM sales_inquiries
         WHERE dedup_hash = $1 AND created_at > now() - interval '15 minutes'
         ORDER BY created_at DESC LIMIT 1`,
        [dedupHash],
      );
      if (dupRows.length > 0) {
        return res.status(200).json({
          accepted: true,
          duplicate: true,
          inquiryId: dupRows[0].id,
          message: "We already received your recent inquiry and our team has it queued for review.",
        });
      }

      const isEnterprise = data.inquiryType === "enterprise";
      const isPartner = data.inquiryType === "consultant_partner";
      const isFounding = data.inquiryType === "founding_customer";
      const estimatedMonthlyCents = isPartner
        ? computePartnerEstimateMonthlyCents(data.currentClientTenants)
        : null;

      let campaignId: number | null = null;
      let campaignVersionId: number | null = null;
      if (isFounding) {
        const { rows: [camp] } = await pool.query(
          `SELECT c.id AS campaign_id, v.id AS version_id
           FROM promotional_campaigns c
           LEFT JOIN promotional_campaign_versions v ON v.campaign_id = c.id AND v.state = 'approved'
           WHERE c.campaign_key = 'founding-customer-2026'
           ORDER BY v.version_number DESC LIMIT 1`,
        );
        campaignId = camp?.campaign_id ?? null;
        campaignVersionId = camp?.version_id ?? null;
      }

      const { rows: [created] } = await pool.query(
        `INSERT INTO sales_inquiries (
           inquiry_type, status, first_name, last_name, business_email,
           company_name, job_title, company_website, tenant_count_label,
           current_client_tenants, anticipated_client_tenants, estimated_monthly_cents,
           annual_revenue_range, requirements, interested_plan_id, preferred_interval,
           additional_pro_tenants, contact_consent, campaign_id, campaign_version_id,
           dedup_hash, source_ip_hash
         )
         VALUES ($1, 'new', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         RETURNING id, inquiry_type, status, created_at`,
        [
          data.inquiryType,
          data.firstName,
          data.lastName,
          emailNorm,
          data.companyName,
          isEnterprise || isFounding ? (data.jobTitle || null) : null,
          isPartner ? (data.companyWebsite || null) : null,
          isEnterprise || isFounding ? data.tenantCountLabel : null,
          isPartner ? data.currentClientTenants : null,
          isPartner ? (data.anticipatedClientTenants ?? null) : null,
          estimatedMonthlyCents,
          isEnterprise || isFounding ? (data.annualRevenueRange || null) : null,
          data.requirements || "Founding Customer waitlist inquiry",
          isFounding ? data.interestedPlanId : null,
          isFounding ? data.preferredInterval : null,
          isFounding && data.interestedPlanId === "pro" ? data.additionalProTenants : 0,
          isFounding ? true : false,
          campaignId,
          campaignVersionId,
          dedupHash,
          ipHash,
        ],
      );

      await notificationHook.notify({
        inquiryId: created.id,
        inquiryType: data.inquiryType,
        businessEmail: emailNorm,
        companyName: data.companyName,
      }).catch(() => {});

      // Durable outbox scheduling (strictly suppressed by default in dev; failure never rolls back inquiry)
      const confirmationType = isFounding
        ? "founding_waitlist_confirmation"
        : isEnterprise
          ? "enterprise_inquiry_confirmation"
          : "partner_inquiry_confirmation";
      await scheduleNotification({
        businessEventKey: `inquiry-confirmation:${created.id}`,
        notificationType: confirmationType,
        recipientEmail: emailNorm,
        templateData: { firstName: data.firstName, companyName: data.companyName },
        correlationId: `inquiry:${created.id}`,
      }).catch(() => {});

      return res.status(201).json({
        accepted: true,
        duplicate: false,
        inquiryId: created.id,
        inquiryType: created.inquiry_type,
        status: created.status,
        message: isFounding
          ? "You're on the Founding Customer waitlist. We'll contact you when enrollment becomes available. No payment has been collected."
          : isEnterprise
            ? "Thank you. Your Enterprise inquiry has been recorded. Enterprise agreements are custom-scoped and our team will follow up directly."
            : "Thank you. Your Consultant Partner inquiry has been recorded. Partner enrollment requires manual administrator approval and explicit client authorization.",
      });
    } catch (err: any) {
      return res.status(500).json({ message: "Unable to record your inquiry right now. Please try again later." });
    }
  });

  // Platform Super Admin: Sales & Partnerships listing with search and filtering
  app.get("/api/platform-admin/inquiries", requireSuperAdmin, async (req, res) => {
    try {
      const typeFilter = typeof req.query.type === "string" && ["enterprise", "consultant_partner", "founding_customer"].includes(req.query.type)
        ? req.query.type
        : null;
      const statusFilter = typeof req.query.status === "string" && (INQUIRY_STATUSES as readonly string[]).includes(req.query.status)
        ? req.query.status
        : null;
      const search = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";

      const where: string[] = [];
      const params: unknown[] = [];
      if (typeFilter) {
        params.push(typeFilter);
        where.push(`inquiry_type = $${params.length}`);
      }
      if (statusFilter) {
        params.push(statusFilter);
        where.push(`status = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        where.push(`(company_name ILIKE $${params.length} OR business_email ILIKE $${params.length} OR first_name ILIKE $${params.length} OR last_name ILIKE $${params.length})`);
      }

      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const { rows } = await pool.query(
        `SELECT id, inquiry_type, status, first_name, last_name, business_email,
                company_name, job_title, company_website, tenant_count_label,
                current_client_tenants, anticipated_client_tenants, estimated_monthly_cents,
                annual_revenue_range, requirements, internal_notes,
                interested_plan_id, preferred_interval, additional_pro_tenants,
                qualification_status, campaign_id, campaign_version_id,
                linked_workspace_id, linked_subscription_id, created_at, updated_at
         FROM sales_inquiries
         ${clause}
         ORDER BY created_at DESC
         LIMIT 200`,
        params,
      );

      const { rows: auditRows } = await pool.query(
        `SELECT id, inquiry_id, actor_user_id, actor_name, previous_status, new_status, note, created_at
         FROM sales_inquiry_audit
         ORDER BY created_at DESC
         LIMIT 100`,
      );

      return res.json({ inquiries: rows, audit: auditRows });
    } catch (err: any) {
      return res.status(500).json({ message: "Unable to load Sales & Partnerships inquiries." });
    }
  });

  // Platform Super Admin: Update inquiry status / internal notes with mandatory audit trail.
  // Transitioning to 'won' NEVER automatically provisions a subscription or grants workspace access.
  app.patch("/api/platform-admin/inquiries/:id", requireSuperAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid inquiry ID." });
      }
      const schema = z.object({
        status: z.enum(INQUIRY_STATUSES).optional(),
        internalNotes: z.string().max(4000).nullable().optional(),
        auditNote: z.string().max(500).optional(),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid inquiry update." });
      }

      const { rows: [existing] } = await pool.query(
        `SELECT id, status, internal_notes FROM sales_inquiries WHERE id = $1`,
        [id],
      );
      if (!existing) {
        return res.status(404).json({ message: "Inquiry not found." });
      }

      const nextStatus = parsed.data.status ?? existing.status;
      const nextNotes = parsed.data.internalNotes !== undefined ? parsed.data.internalNotes : existing.internal_notes;

      const { rows: [updated] } = await pool.query(
        `UPDATE sales_inquiries
         SET status = $2, internal_notes = $3, updated_at = now()
         WHERE id = $1
         RETURNING id, inquiry_type, status, first_name, last_name, business_email,
                   company_name, internal_notes, updated_at`,
        [id, nextStatus, nextNotes],
      );

      if (nextStatus !== existing.status || parsed.data.auditNote) {
        await pool.query(
          `INSERT INTO sales_inquiry_audit (inquiry_id, actor_user_id, actor_name, previous_status, new_status, note)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            id,
            req.user?.id ?? null,
            req.user?.name ?? req.user?.email ?? "Platform Admin",
            existing.status,
            nextStatus,
            parsed.data.auditNote ?? (nextStatus === "won" ? "Marked Won (manual provisioning still required)" : null),
          ],
        );
      }

      return res.json({ inquiry: updated });
    } catch (err: any) {
      return res.status(500).json({ message: "Unable to update inquiry." });
    }
  });
}
