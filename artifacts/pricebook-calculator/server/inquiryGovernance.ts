/**
 * Independent public inquiry channels and test record classification (Phase 6G.12F.6A.2, migration 0015).
 * Everything here fails closed: a missing, partial or unreadable configuration means "closed".
 */
import type { Express, Request, Response } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { billingAudit } from "./billingState";
import { platformCsrf, requirePlatformOwner, requireRecentSignIn } from "./platformSecurity";
import { getConsentLifecycleReady } from "./consentLifecycle";
import {
  evaluateProductionWaitlistReadiness,
  getProspectPrivacySchemaState,
  getRateLimitConfig,
  resolveInquiryEnvironment,
  resolveRateLimitHmacSecret,
  currentRateLimitEnv,
  type InquiryEnvironment,
} from "./salesInquiries";
import {
  INQUIRY_CHANNEL_CLOSED,
  INQUIRY_CHANNEL_LABELS,
  inquiryChannelOpenPhrase,
  type ManagedChannel,
} from "@shared/inquiryChannels";

/** True for a classified test record. Safe before 0015: a missing column reads as "not a test record". */
export const isTestRecordSql = (row = "sales_inquiries") =>
  `COALESCE((to_jsonb(${row}) ->> 'is_test_record')::boolean, FALSE)`;

type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export class InquiryChannelClosedError extends Error {
  constructor(readonly channel: "founding_customer" | ManagedChannel) {
    super(INQUIRY_CHANNEL_CLOSED[channel].message);
  }
}

export async function getInquiryGovernanceReady(db: Db = pool): Promise<boolean> {
  const { rows: [r] } = await db.query(
    `SELECT to_regprocedure('public.inquiry_governance_0015_installed()') IS NOT NULL AS marker,
       (SELECT COUNT(*)::int FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'sales_inquiries'
           AND column_name IN ('is_test_record', 'test_classified_at', 'test_classified_by_user_id',
                               'test_classified_by_name', 'test_classification_reason')) AS columns,
       (SELECT COUNT(*)::int FROM pg_trigger WHERE tgenabled IN ('O', 'A') AND (tgname, tgrelid) IN (
          ('trg_sales_inquiries_channel_open', to_regclass('public.sales_inquiries')),
          ('trg_public_inquiry_channels_no_delete', to_regclass('public.public_inquiry_channels')),
          ('trg_inquiry_test_events_append_only', to_regclass('public.inquiry_test_classification_events')),
          ('trg_sales_inquiries_test_record_guard', to_regclass('public.sales_inquiries')),
          ('trg_promotional_enrollments_test_record_guard', to_regclass('public.promotional_enrollments')))) AS triggers,
       (to_regclass('public.inquiry_test_record_submissions') IS NOT NULL) AS submissions`,
  );
  return r.marker === true && r.columns === 5 && r.triggers === 5 && r.submissions === true;
}

/** 0012 audit immutability, 0013 suppression and 0014 consent lifecycle. */
async function requiredProtectionsReady(): Promise<boolean> {
  const { rows: [r] } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM pg_trigger WHERE tgenabled IN ('O', 'A') AND (tgname, tgrelid) IN (
       ('trg_platform_audit_logs_immutable', to_regclass('public.platform_audit_logs')),
       ('trg_billing_audit_logs_immutable', to_regclass('public.billing_audit_logs')))`,
  );
  return r.n === 2 && (await getProspectPrivacySchemaState()) === "complete" && (await getConsentLifecycleReady());
}

/** Why the channel could not take submissions if it were switched on. */
export async function inquiryOpeningBlockers(environment: InquiryEnvironment): Promise<string[]> {
  const blockers: string[] = [];
  try {
    if (!(await getInquiryGovernanceReady())) blockers.push("Database update 0015 is not fully installed.");
    try {
      const env = currentRateLimitEnv();
      getRateLimitConfig(env, environment);
      resolveRateLimitHmacSecret(env, environment);
    } catch {
      blockers.push("Inquiry protection configuration is missing or invalid.");
    }
    if (environment === "production") {
      if (!(await requiredProtectionsReady())) {
        blockers.push("Required database protections (0012, 0013, 0014) are incomplete.");
      }
      blockers.push(...evaluateProductionWaitlistReadiness().blockers);
    }
  } catch {
    blockers.push("Availability configuration could not be read.");
  }
  return blockers;
}

async function channelIsOpen(db: Db, environment: InquiryEnvironment, channel: ManagedChannel, lock = false) {
  const { rows: [row] } = await db.query(
    `SELECT is_open FROM public_inquiry_channels WHERE environment = $1 AND channel = $2${lock ? " FOR SHARE" : ""}`,
    [environment, channel],
  );
  return row?.is_open === true;
}

/** The switch itself: false unless 0015 is complete and the row says open. */
export async function isInquiryChannelSwitchedOn(environment: InquiryEnvironment, channel: ManagedChannel) {
  try {
    return (await getInquiryGovernanceReady()) && (await channelIsOpen(pool, environment, channel));
  } catch {
    return false;
  }
}

export async function evaluateInquiryChannel(environment: InquiryEnvironment, channel: ManagedChannel) {
  const blockers = await inquiryOpeningBlockers(environment);
  let configuredOpen = false;
  try {
    // Reported even when the installation is partial, so the owner can still see and close an open switch.
    configuredOpen = await channelIsOpen(pool, environment, channel);
  } catch {
    if (!blockers.length) blockers.push("Availability configuration could not be read.");
  }
  return { configuredOpen, effectiveOpen: configuredOpen && blockers.length === 0, blockers };
}

/** Inside the persistence transaction: holds the switch until commit, so a closure cannot be overtaken. */
export async function assertInquiryChannelStillOpen(
  client: Db, environment: InquiryEnvironment, channel: "founding_customer" | ManagedChannel,
) {
  if (channel === "founding_customer") {
    const { rows: [launch] } = await client.query(
      `SELECT public_waitlist_open FROM billing_launch_state WHERE id = 1 FOR SHARE`);
    const { rows: [campaign] } = await client.query(
      `SELECT waitlist_enabled, lifecycle_state FROM promotional_campaigns
        WHERE campaign_key = 'founding-customer-2026' FOR SHARE`);
    if (launch?.public_waitlist_open === true && campaign?.waitlist_enabled === true &&
        ["approved", "scheduled", "active"].includes(campaign.lifecycle_state)) return;
  } else if (await channelIsOpen(client, environment, channel, true)) {
    return;
  }
  throw new InquiryChannelClosedError(channel);
}

const AVAILABILITY_ACTIONS = ["waitlist.availability_updated", "inquiry_channel.availability_updated"];

/** Environment-scoped availability history for all three channels, including earlier waitlist records. */
export async function availabilityHistory(environment: InquiryEnvironment) {
  const { rows } = await pool.query(
    `SELECT a.id, a.action, a.reason, a."before", a."after", a.created_at, u.name AS actor_name
       FROM billing_audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.action = ANY($1) AND a."after" ->> 'environment' = $2
      ORDER BY a.id DESC LIMIT 100`,
    [AVAILABILITY_ACTIONS, environment],
  );
  return rows.map((r) => {
    const founding = r.action === "waitlist.availability_updated";
    return {
      id: r.id as number,
      channel: founding ? "founding_customer" : (r.after.channel as ManagedChannel),
      before: Boolean(founding ? r.before?.publicWaitlistOpen : r.before?.open),
      after: Boolean(founding ? r.after?.publicWaitlistOpen : r.after?.open),
      reason: r.reason as string,
      actorName: (r.actor_name ?? "Platform Admin") as string,
      at: r.created_at as string,
    };
  });
}

/** The three channel cards shown in Platform Admin. */
export async function describeInquiryChannels(
  environment: InquiryEnvironment,
  founding: { publicWaitlistOpen: boolean; foundingWaitlistOpen: boolean; campaignWaitlistEnabled: boolean; campaignLifecycleState: string | null },
) {
  const history = await availabilityHistory(environment);
  const lastChange = (channel: string) => history.find((h) => h.channel === channel) ?? null;
  const foundingBlockers: string[] = [];
  if (!founding.campaignWaitlistEnabled) foundingBlockers.push("The Founding Customer campaign waitlist flag is off.");
  if (!["approved", "scheduled", "active"].includes(founding.campaignLifecycleState ?? "")) {
    foundingBlockers.push("The Founding Customer campaign is not approved.");
  }
  // Gate readiness blocks opening. It does not change how an already open waitlist behaves.
  if (!founding.publicWaitlistOpen && environment === "production") {
    foundingBlockers.push(...(await inquiryOpeningBlockers(environment)));
  }
  const channels: Array<{ channel: string; label: string; configuredOpen: boolean; effectiveOpen: boolean; blockers: string[] }> = [{
    channel: "founding_customer", label: INQUIRY_CHANNEL_LABELS.founding_customer,
    configuredOpen: founding.publicWaitlistOpen, effectiveOpen: founding.foundingWaitlistOpen, blockers: foundingBlockers,
  }];
  for (const channel of ["enterprise", "consultant_partner"] as const) {
    channels.push({ channel, label: INQUIRY_CHANNEL_LABELS[channel], ...(await evaluateInquiryChannel(environment, channel)) });
  }
  return { channels: channels.map((c) => ({ ...c, lastChange: lastChange(c.channel) })), history };
}

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: object = {}) {
    super(message);
  }
}

const reason = z.string().trim().min(5, "Provide a brief reason (at least 5 characters).").max(500);
const environmentName = z.enum(["development", "production"]);
const confirmed = z.literal(true, { errorMap: () => ({ message: "Explicit confirmation is required." }) });

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function platformAudit(client: PoolClient, req: Request, action: string, why: string, details: object) {
  await client.query(
    `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
     VALUES ($1, $2, NULL, NULL, $3, $4::json, 'success')`,
    [req.user?.id ?? null, action, why, JSON.stringify(details)],
  );
}

const actorName = (req: Request) => req.user?.name ?? req.user?.email ?? "Platform Owner";
const positiveId = (raw: unknown) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new Refusal(400, "invalid_request", "Invalid ID.");
  return id;
};

export function registerInquiryGovernance(app: Express) {
  const guard = [requirePlatformOwner, platformCsrf, requireRecentSignIn] as const;

  const route = <T extends z.ZodTypeAny>(
    method: "post" | "patch", path: string, schema: T,
    handler: (req: Request, body: z.infer<T>, environment: InquiryEnvironment) => Promise<object>,
  ) =>
    app[method](path, ...guard, async (req: Request, res: Response) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        const parsed = schema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new Refusal(400, "invalid_request", parsed.error.errors[0]?.message ?? "Invalid request.");
        }
        const environment = resolveInquiryEnvironment();
        if ("expectedEnvironment" in parsed.data && parsed.data.expectedEnvironment !== environment) {
          throw new Refusal(400, "environment_mismatch", `This server is the ${environment} environment.`);
        }
        // Closing a channel stays possible even when the installation is partial.
        const closing = "open" in parsed.data && parsed.data.open === false;
        if (!closing && !(await getInquiryGovernanceReady())) {
          throw new Refusal(503, "inquiry_governance_migration_required", "Database update 0015 is not fully installed.");
        }
        res.json(await handler(req, parsed.data, environment));
      } catch (error) {
        if (error instanceof Refusal) {
          return res.status(error.status).json({ code: error.code, message: error.message, ...error.extra });
        }
        return res.status(500).json({ message: "Unable to complete the request." });
      }
    });

  route("patch", "/api/platform-admin/inquiry-channels/:channel", z.object({
    open: z.boolean(), expectedEnvironment: environmentName, reason, confirmChange: confirmed,
    productionConfirmPhrase: z.string().optional(),
  }).strict(), async (req, body, environment) => {
    const channel = req.params.channel as ManagedChannel;
    if (channel !== "enterprise" && channel !== "consultant_partner") {
      throw new Refusal(404, "unknown_channel", "Unknown inquiry channel.");
    }
    // Closing never needs the phrase or readiness, so a mistaken opening can always be undone.
    if (body.open) {
      if (environment === "production" && body.productionConfirmPhrase !== inquiryChannelOpenPhrase(channel)) {
        throw new Refusal(400, "production_confirmation_phrase_required",
          `Type the exact confirmation phrase: ${inquiryChannelOpenPhrase(channel)}`);
      }
      const blockers = await inquiryOpeningBlockers(environment);
      if (blockers.length) {
        throw new Refusal(409, "production_readiness_incomplete", "This channel is not ready to open.", { blockers });
      }
    }
    return transaction(async (client) => {
      const { rows: [row] } = await client.query(
        `SELECT is_open FROM public_inquiry_channels WHERE environment = $1 AND channel = $2 FOR UPDATE`,
        [environment, channel]);
      if (!row) throw new Refusal(409, "channel_configuration_missing", "Channel configuration is missing.");
      if (row.is_open === body.open) return { channel, open: body.open, unchanged: true };
      await client.query(
        `UPDATE public_inquiry_channels SET is_open = $3, updated_at = now() WHERE environment = $1 AND channel = $2`,
        [environment, channel, body.open]);
      await billingAudit(client, req.user?.id ?? null, "inquiry_channel.availability_updated", null, body.reason,
        { channel, open: row.is_open === true, environment }, { channel, open: body.open, environment });
      await platformAudit(client, req, "inquiry_channel_availability_updated", body.reason,
        { environment, channel, previousOpen: row.is_open === true, newOpen: body.open });
      return { channel, open: body.open, unchanged: false };
    });
  });

  const classificationBody = z.object({ expectedEnvironment: environmentName, reason, confirm: confirmed }).strict();

  const classify = (path: string, classified: boolean) =>
    route("post", path, classificationBody, async (req, body, environment) => {
      const id = positiveId(req.params.id);
      return transaction(async (client) => {
        const { rows: [row] } = await client.query(
          `SELECT * FROM sales_inquiries WHERE id = $1 AND environment = $2 FOR UPDATE`, [id, environment]);
        if (!row) throw new Refusal(404, "inquiry_not_found", "Inquiry not found in this environment.");
        if (row.is_test_record === classified) {
          throw new Refusal(409, "classification_unchanged",
            classified ? "This inquiry is already a test record." : "This inquiry is not a test record.");
        }
        if (classified) {
          const activity: string[] = [];
          if (row.linked_workspace_id || row.linked_subscription_id) activity.push("It is linked to a workspace or subscription.");
          if (row.status === "won") activity.push("It is marked Won.");
          if (["invited", "enrollment_started", "subscription_activated", "active_customer"].includes(row.qualification_status)) {
            activity.push("It is in a commercial enrollment stage.");
          }
          const { rows: [use] } = await client.query(
            `SELECT (SELECT COUNT(*)::int FROM promotional_enrollments WHERE inquiry_id = $1) AS enrollments,
                    (SELECT COUNT(*)::int FROM notification_outbox
                      WHERE correlation_id = 'inquiry:' || $1::text AND environment = $2
                        AND state IN ('reserved', 'pending', 'sending', 'deferred', 'reconciliation_required')) AS pending`,
            [id, environment]);
          if (use.enrollments) activity.push("It has a promotional invitation or allocation.");
          if (use.pending) activity.push("It has email that is queued or awaiting reconciliation.");
          if (activity.length) {
            throw new Refusal(409, "test_record_has_commercial_activity",
              `This inquiry cannot be marked as test. ${activity.join(" ")}`, { activity });
          }
        }
        // updated_at is left alone: classification is not a change to the inquiry itself.
        await client.query(
          `UPDATE sales_inquiries
              SET is_test_record = $3,
                  test_classified_at = CASE WHEN $3 THEN now() END,
                  test_classified_by_user_id = CASE WHEN $3 THEN $4::integer END,
                  test_classified_by_name = CASE WHEN $3 THEN $5 END,
                  test_classification_reason = CASE WHEN $3 THEN $6 END
            WHERE id = $1 AND environment = $2`,
          [id, environment, classified, req.user?.id ?? null, actorName(req), body.reason]);
        const action = classified ? "classified" : "removed";
        await client.query(
          `INSERT INTO inquiry_test_classification_events (environment, inquiry_id, action, actor_user_id, actor_name, reason)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [environment, id, action, req.user?.id ?? null, actorName(req), body.reason]);
        const stage = row.qualification_status ?? row.status;
        await client.query(
          `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, environment, req.user?.id ?? null, actorName(req), stage,
            classified ? "test_record_classified" : "test_classification_removed", body.reason]);
        await platformAudit(client, req, `prospect.test_record_${action}`, body.reason, { environment, inquiryId: id });
        return { id, isTestRecord: classified };
      });
    });

  classify("/api/platform-admin/inquiries/:id/test-classification", true);
  classify("/api/platform-admin/inquiries/:id/test-classification/remove", false);

  route("post", "/api/platform-admin/inquiries/:id/test-submissions/:submissionId/review",
    z.object({ expectedEnvironment: environmentName, reason }).strict(), async (req, body, environment) => {
      const id = positiveId(req.params.id);
      const submissionId = positiveId(req.params.submissionId);
      return transaction(async (client) => {
        const { rows: [row] } = await client.query(
          `UPDATE inquiry_test_record_submissions SET reviewed_at = now(), reviewed_by_name = $4, review_note = $5
            WHERE id = $1 AND inquiry_id = $2 AND environment = $3 AND reviewed_at IS NULL RETURNING id`,
          [submissionId, id, environment, actorName(req), body.reason]);
        if (!row) throw new Refusal(404, "submission_not_found", "No unreviewed submission found.");
        await platformAudit(client, req, "prospect.test_record_submission_reviewed", body.reason,
          { environment, inquiryId: id, submissionId });
        return { reviewed: true };
      });
    });
}
