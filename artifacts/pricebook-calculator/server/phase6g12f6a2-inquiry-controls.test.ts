import { currentClient } from "./consentTestSupport";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { createServer } from "node:http";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import { INQUIRY_CHANNEL_CLOSED, inquiryChannelOpenPhrase } from "@shared/inquiryChannels";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { initializeBillingFoundation } from "./billingState";
import {
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";
import { registerPromotionalCampaignRoutes, reserveFoundingMembership, prepareScopedFoundingInvitation } from "./promotionalCampaigns";
import { scheduleNotification } from "./notificationService";

const SECRET = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const DEV_ENV = { NODE_ENV: "development", PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent", PUBLIC_INQUIRY_RATE_LIMIT_SECRET: SECRET };
const PROD_ENV = { ...DEV_ENV, NODE_ENV: "production", PRODUCTION_WAITLIST_READINESS_VERIFIED: "true" };
const CHANNELS = ["founding_customer", "enterprise", "consultant_partner"] as const;
type Kind = (typeof CHANNELS)[number];
type Env = "development" | "production";

interface Api {
  submit: (kind: Kind, email: string, extra?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
  get: (url: string, role?: string) => Promise<{ status: number; body: any }>;
  send: (url: string, body: unknown, o?: { role?: string | null; csrf?: boolean; stale?: boolean; method?: string }) => Promise<{ status: number; body: any; text: string }>;
}

async function withApp(environment: Env, run: (api: Api) => Promise<void>) {
  await initializeBillingFoundation();
  setInquiryEnvironmentForTests(environment);
  setRateLimitEnvForTests(environment === "production" ? PROD_ENV : DEV_ENV);
  await resetInquiryRateLimitsForTests();
  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    const age = req.headers["x-test-stale-auth"] ? 3600 : 30;
    req.session = { platformCsrf: "csrf-i" };
    req.auth = Object.assign(() => ({
      tokenType: "session_token", isAuthenticated: Boolean(role), userId: role ? `user_${role}` : null,
      sessionId: "sess_i", sessionClaims: { auth_time: Math.floor(Date.now() / 1000) - age, fva: age > 600 ? [60, 60] : [0, 0] },
    }), { [Symbol.for("@clerk/express.auth")]: true });
    req.isAuthenticated = () => Boolean(role);
    req.user = role
      ? { id: null, name: role, email: `${role}@example.invalid`, platformRole: "super_admin", appStatus: "active", isPlatformOwner: role === "owner" }
      : undefined;
    next();
  });
  registerSalesInquiries(app);
  registerPromotionalCampaignRoutes(app);
  await registerRoutes(createServer(app), app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (url: string, method: string, body: unknown, headers: Record<string, string>) => {
    // node:http is used so production requests can present the canonical Host header.
    const { request } = await import("node:http");
    return new Promise<{ status: number; body: any; text: string }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(`${base}${url}`, {
        method,
        headers: {
          ...(environment === "production" ? { host: "pricebook-calc.com", origin: "https://pricebook-calc.com" } : { origin: base }),
          ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch { /* CSV */ }
          resolve({ status: res.statusCode!, body: parsed, text });
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  };
  try {
    await run({
      submit: (kind, email, extra = {}) => call("/api/public/inquiries", "POST", {
        inquiryType: kind, firstName: "Sam", lastName: "Synthetic", businessEmail: email, companyName: "Synthetic Co",
        requirements: "Synthetic channel submission", contactConsent: true,
        acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        ...(kind === "founding_customer" ? { tenantCountLabel: "1 location", interestedPlanId: "growth", preferredInterval: "annual" }
          : kind === "enterprise" ? { tenantCountLabel: "5–10 locations" } : { currentClientTenants: 3 }),
        ...extra,
      }, {}),
      get: (url, role = "owner") => call(url, "GET", undefined, { "x-test-role": role }),
      send: (url, body, o = {}) => call(url, o.method ?? "POST", body, {
        ...(o.role === null ? {} : { "x-test-role": o.role ?? "owner" }),
        ...(o.csrf === false ? {} : { "x-platform-csrf": "csrf-i" }),
        ...(o.stale ? { "x-test-stale-auth": "1" } : {}),
      }),
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
}

const rows = async (email: string) => (await pool.query(`SELECT * FROM sales_inquiries WHERE business_email = $1 ORDER BY id`, [email])).rows;
const total = async (table: string) => (await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n as number;
async function setChannels(environment: Env, open: Record<Kind, boolean>) {
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = $1 WHERE id = 1`, [open.founding_customer]);
  await pool.query(`UPDATE promotional_campaigns SET waitlist_enabled = TRUE, lifecycle_state = 'approved' WHERE campaign_key = 'founding-customer-2026'`);
  for (const channel of ["enterprise", "consultant_partner"] as const) {
    await pool.query(`UPDATE public_inquiry_channels SET is_open = $3 WHERE environment = $1 AND channel = $2`,
      [environment, channel, open[channel]]);
  }
}
const ALL = (v: boolean) => ({ founding_customer: v, enterprise: v, consultant_partner: v });
const channelUrl = (c: string) => `/api/platform-admin/inquiry-channels/${c}`;
const change = (environment: Env, open: boolean, extra: object = {}) =>
  ({ open, expectedEnvironment: environment, reason: "Synthetic availability change", confirmChange: true, ...extra });
const mark = (environment: Env) => ({ expectedEnvironment: environment, reason: "Owner acceptance test", confirm: true });

test("a fresh install of migration 0015 leaves every new channel closed in both environments", async () => {
  await pool.query(`DROP TABLE public_inquiry_channels CASCADE`);
  const sql = fs.readFileSync(path.resolve(process.cwd(), "migrations/0015_phase6g12f6a2_inquiry_controls_and_test_records.sql"), "utf8");
  await pool.query(sql);
  await pool.query(sql); // rerunnable
  const { rows: state } = await pool.query(`SELECT environment, channel, is_open FROM public_inquiry_channels`);
  assert.equal(state.length, 4);
  assert.ok(state.every((r) => r.is_open === false));
  await assert.rejects(pool.query(`DELETE FROM public_inquiry_channels`), /inquiry_governance_protected/);
});

for (const environment of ["development", "production"] as const) {
  test(`${environment}: all eight channel combinations are independent`, async () => {
    await withApp(environment, async (api) => {
      for (let mask = 0; mask < 8; mask++) {
        const open = Object.fromEntries(CHANNELS.map((c, i) => [c, Boolean(mask & (1 << i))])) as Record<Kind, boolean>;
        await setChannels(environment, open);
        await resetInquiryRateLimitsForTests();
        for (const kind of CHANNELS) {
          const email = `combo-${environment}-${mask}-${kind}@example.invalid`;
          const res = await api.submit(kind, email);
          assert.equal(res.status, open[kind] ? 202 : 403, `${mask} ${kind}`);
          if (!open[kind]) assert.deepEqual(res.body, INQUIRY_CHANNEL_CLOSED[kind]);
          assert.equal((await rows(email)).length, open[kind] ? 1 : 0);
        }
      }
    });
  });
}

test("a closed channel creates no inquiry, duplicate count, email record or acceptance capacity", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    assert.equal((await api.submit("enterprise", "dup-closed@example.invalid")).status, 202);
    await setChannels("development", ALL(false));
    const before = [await total("sales_inquiries"), await total("notification_outbox"), await total("public_inquiry_rate_limits")];
    const [row] = await rows("dup-closed@example.invalid");
    for (const extra of [{}, { marketingConsent: true }, { acknowledgedDisclosureVersion: "2026-04-prelaunch-v1" }, { websiteTrap: "bot" }]) {
      assert.equal((await api.submit("enterprise", "dup-closed@example.invalid", extra)).status, 403);
    }
    assert.deepEqual([await total("sales_inquiries"), await total("notification_outbox"), await total("public_inquiry_rate_limits")], before);
    assert.deepEqual((await rows("dup-closed@example.invalid"))[0], row);
    // The database refuses too, so an older application build cannot bypass a closed channel.
    await assert.rejects(pool.query(
      `INSERT INTO sales_inquiries (environment, inquiry_type, first_name, last_name, business_email, company_name, requirements, dedup_hash)
       VALUES ('development','consultant_partner','a','b','old@example.invalid','c','d','old-1')`), /inquiry_channel_closed/);
  });
});

test("opening requires the owner, CSRF, a recent sign-in, a reason and confirmation; closing is always possible", async () => {
  await withApp("production", async (api) => {
    await setChannels("production", ALL(false));
    const url = channelUrl("enterprise");
    const good = change("production", true, { productionConfirmPhrase: inquiryChannelOpenPhrase("enterprise") });
    const patch = (body: unknown, o: object = {}) => api.send(url, body, { method: "PATCH", ...o });
    assert.equal((await patch(good, { role: null })).status, 401);
    assert.equal((await patch(good, { role: "admin" })).body.code, "platform_owner_required");
    assert.equal((await patch(good, { csrf: false })).status, 403);
    assert.equal((await patch(good, { stale: true })).status, 403);
    assert.equal((await patch({ ...good, reason: "no" })).status, 400);
    assert.equal((await patch({ ...good, confirmChange: false })).status, 400);
    assert.equal((await patch({ ...good, expectedEnvironment: "development" })).body.code, "environment_mismatch");
    assert.equal((await patch({ ...good, productionConfirmPhrase: inquiryChannelOpenPhrase("consultant_partner") })).body.code,
      "production_confirmation_phrase_required");

    setRateLimitEnvForTests({ ...PROD_ENV, PRODUCTION_WAITLIST_READINESS_VERIFIED: "false" });
    const blocked = await patch(good);
    assert.equal(blocked.status, 409);
    assert.ok(blocked.body.blockers.length >= 1);
    setRateLimitEnvForTests(PROD_ENV);
    assert.equal((await patch(good)).body.open, true);
    assert.equal((await api.submit("enterprise", "ready@example.invalid")).status, 202);
    assert.equal((await api.submit("consultant_partner", "other@example.invalid")).status, 403, "one channel never opens another");

    // Readiness lost after opening: fail closed to the public, and the owner can still close without a phrase.
    setRateLimitEnvForTests({ ...PROD_ENV, PRODUCTION_WAITLIST_READINESS_VERIFIED: "false" });
    assert.equal((await api.submit("enterprise", "lost@example.invalid")).status, 403);
    const view = await api.get("/api/platform-admin/inquiries", "admin");
    const card = view.body.channels.find((c: any) => c.channel === "enterprise");
    assert.equal(card.configuredOpen, true);
    assert.equal(card.effectiveOpen, false);
    assert.equal(view.body.canManageWaitlistAvailability, false);
    assert.equal((await patch(change("production", false))).body.open, false);

    const history = (await api.get("/api/platform-admin/inquiries")).body.channelHistory.filter((h: any) => h.channel === "enterprise");
    assert.deepEqual(history.map((h: any) => [h.before, h.after]), [[true, false], [false, true]]);
    assert.ok(history.every((h: any) => h.actorName && h.reason && h.at));
  });
  await withApp("development", async (api) => {
    const history = (await api.get("/api/platform-admin/inquiries")).body.channelHistory;
    assert.equal(history.length, 0, "history is environment scoped");
  });
});

test("an unreadable or partial installation closes Enterprise and Partner and leaves Founding Customer as before", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    await pool.query(`ALTER TABLE sales_inquiries DISABLE TRIGGER trg_sales_inquiries_channel_open`);
    assert.equal((await api.submit("enterprise", "partial@example.invalid")).status, 403);
    assert.equal((await api.submit("founding_customer", "partial-f@example.invalid")).status, 202);
    const open = await api.send(channelUrl("enterprise"), change("development", true), { method: "PATCH" });
    assert.equal(open.status, 503);
    const card = (await api.get("/api/platform-admin/inquiries")).body.channels.find((c: any) => c.channel === "enterprise");
    assert.deepEqual([card.configuredOpen, card.effectiveOpen], [true, false]);
    const close = await api.send(channelUrl("enterprise"), change("development", false), { method: "PATCH" });
    assert.equal(close.status, 200, "emergency closure works with a partial installation");
    await pool.query(`ALTER TABLE sales_inquiries ENABLE TRIGGER trg_sales_inquiries_channel_open`);
    await pool.query(`DELETE FROM public_inquiry_rate_limits`);
  });
});

test("a submission in flight finishes before a closure commits, and nothing arrives afterwards", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `INSERT INTO sales_inquiries (environment, inquiry_type, first_name, last_name, business_email, company_name, requirements, dedup_hash)
         VALUES ('development','enterprise','a','b','inflight@example.invalid','c','d','race-1')`);
      let closed = false;
      const closing = api.send(channelUrl("enterprise"), change("development", false), { method: "PATCH" })
        .then((r) => { closed = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(closed, false, "closure waits for the in-flight submission");
      await holder.query("COMMIT");
      assert.equal((await closing).status, 200);
    } finally {
      holder.release();
    }
    assert.equal((await rows("inflight@example.invalid")).length, 1);
    await setChannels("development", ALL(true));
    const results = await Promise.all([
      api.submit("consultant_partner", "race-a@example.invalid"),
      api.send(channelUrl("consultant_partner"), change("development", false), { method: "PATCH" }),
      api.submit("consultant_partner", "race-b@example.invalid"),
    ]);
    for (const [i, email] of [[0, "race-a@example.invalid"], [2, "race-b@example.invalid"]] as const) {
      assert.ok([202, 403].includes(results[i].status), String(results[i].status));
      assert.equal((await rows(email)).length, results[i].status === 202 ? 1 : 0);
    }
    assert.equal((await api.submit("consultant_partner", "race-c@example.invalid")).status, 403);
  });
});

for (const kind of CHANNELS) {
  test(`${kind}: test classification is protected, preserves evidence, excludes from commerce and reverses cleanly`, async () => {
    await withApp("development", async (api) => {
      await setChannels("development", ALL(true));
      const email = `classify-${kind}@example.invalid`;
      assert.equal((await api.submit(kind, email, { marketingConsent: true })).status, 202);
      const [original] = await rows(email);
      const url = `/api/platform-admin/inquiries/${original.id}/test-classification`;
      assert.equal((await api.send(url, mark("development"), { role: "admin" })).status, 403);
      assert.equal((await api.send(url, mark("development"), { csrf: false })).status, 403);
      assert.equal((await api.send(url, mark("development"), { stale: true })).status, 403);
      assert.equal((await api.send(url, { ...mark("development"), confirm: false })).status, 400);
      assert.equal((await api.send(url, { ...mark("development"), reason: "" })).status, 400);
      assert.equal((await api.send(url, mark("production"))).body.code, "environment_mismatch");

      const before = (await api.get("/api/platform-admin/inquiries")).body;
      assert.equal((await api.send(url, mark("development"))).status, 200);
      assert.equal((await api.send(url, mark("development"))).body.code, "classification_unchanged");

      const [classified] = await rows(email);
      const evidence = ({ is_test_record, test_classified_at, test_classified_by_user_id, test_classified_by_name, test_classification_reason, ...rest }: any) => rest;
      assert.deepEqual(evidence(classified), evidence(original), "nothing but the classification changes");

      const after = (await api.get("/api/platform-admin/inquiries")).body;
      assert.equal(after.counts.total, before.counts.total - 1);
      assert.equal(after.testRecordCount, before.testRecordCount + 1);
      assert.ok(!after.inquiries.some((i: any) => i.id === original.id), "default list is commercial only");
      for (const view of ["test", "all"]) {
        const list = (await api.get(`/api/platform-admin/inquiries?view=${view}`)).body.inquiries;
        assert.ok(list.some((i: any) => i.id === original.id && i.is_test_record), view);
      }
      if (kind === "founding_customer") {
        assert.equal(after.pipelineMetrics.totalUniqueFoundingProspects, before.pipelineMetrics.totalUniqueFoundingProspects - 1);
      }
      for (const exportProfile of ["operational", "marketing"]) {
        const csv = await api.send("/api/platform-admin/inquiries/export", { exportProfile });
        assert.ok(!csv.text.includes(email), exportProfile);
      }

      // Pipeline, invitations, allocations and email are refused, in the application and in the database.
      const patch = await api.send(`/api/platform-admin/inquiries/${original.id}`,
        kind === "founding_customer" ? { acquisitionStage: "under_review" } : { status: "contacted" }, { method: "PATCH" });
      assert.equal(patch.body.code, "test_record_excluded");
      await assert.rejects(pool.query(`UPDATE sales_inquiries SET status = 'won' WHERE id = $1`, [original.id]), /test_record_excluded/);
      const reservation = await reserveFoundingMembership({ organizationKey: `org-${kind}`, inquiryId: original.id, planId: "growth", billingInterval: "annual" });
      assert.equal(reservation.code, "test_record_excluded");
      await assert.rejects(prepareScopedFoundingInvitation({ inquiryId: original.id, organizationKey: `org-${kind}`, actorUserId: null, actorName: "x" }), /Test records/);
      await assert.rejects(pool.query(
        `INSERT INTO promotional_enrollments (campaign_id, campaign_version_id, organization_key, inquiry_id, state)
         SELECT c.id, v.id, $1, $2, 'invited' FROM promotional_campaigns c JOIN promotional_campaign_versions v ON v.campaign_id = c.id LIMIT 1`,
        [`direct-${kind}`, original.id]), /test_record_excluded/);
      await assert.rejects(scheduleNotification({
        businessEventKey: `followup-${kind}`, notificationType: "enterprise_inquiry_confirmation", recipientEmail: email,
        templateData: { firstName: "Sam" }, correlationId: `inquiry:${original.id}`,
      }), /test_record_excluded/);

      // A repeat submission stays a test record and is kept for review.
      const outbox = await total("notification_outbox");
      assert.equal((await api.submit(kind, email, { requirements: "Genuine interest, please call" })).status, 202);
      const [repeated] = await rows(email);
      assert.equal(repeated.is_test_record, true);
      assert.equal(repeated.duplicate_submission_count, original.duplicate_submission_count + 1);
      assert.equal(await total("notification_outbox"), outbox);
      const held = (await api.get(`/api/platform-admin/inquiries/${original.id}/held-submissions`)).body.items[0];
      assert.equal(held.submission.requirements, "Genuine interest, please call");
      assert.equal(held.reviewed_at, null);
      const review = `/api/platform-admin/inquiries/${original.id}/test-submissions/${held.id}/review`;
      assert.equal((await api.send(review, { expectedEnvironment: "development", reason: "Reviewed it" }, { role: "admin" })).status, 403);
      assert.equal((await api.send(review, { expectedEnvironment: "development", reason: "Reviewed it" })).status, 200);

      // Privacy handling stays available and effective.
      const withdrawal = await api.send(`/api/platform-admin/inquiries/${original.id}/withdraw-marketing-consent`, currentClient({ reason: "Verified withdrawal" }));
      assert.equal(withdrawal.status, 200);
      const request = await api.send(`/api/platform-admin/inquiries/${original.id}/privacy-requests`, { requestType: "access", reason: "Synthetic access request" });
      assert.equal(request.status, 201);

      // Removal restores nothing by itself.
      const [marked] = await rows(email);
      const counts = [await total("notification_outbox"), await total("promotional_enrollments")];
      assert.equal((await api.send(`${url}/remove`, mark("development"), { role: "admin" })).status, 403);
      assert.equal((await api.send(`${url}/remove`, mark("development"))).status, 200);
      const [restored] = await rows(email);
      assert.equal(restored.is_test_record, false);
      assert.deepEqual(evidence(restored), evidence(marked));
      assert.equal(restored.marketing_consent, false);
      assert.deepEqual([await total("notification_outbox"), await total("promotional_enrollments")], counts);
      const trail = (await api.get("/api/platform-admin/inquiries")).body.testHistory.filter((h: any) => h.inquiry_id === original.id);
      assert.deepEqual(trail.map((h: any) => h.action), ["removed", "classified"]);
      await assert.rejects(pool.query(`UPDATE inquiry_test_classification_events SET reason = 'x'`), /inquiry_governance_protected/);
      await assert.rejects(pool.query(`DELETE FROM inquiry_test_classification_events`), /inquiry_governance_protected/);
    });
  });
}

test("records with commercial activity cannot be marked as test, and nothing is released", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    assert.equal((await api.submit("founding_customer", "busy@example.invalid")).status, 202);
    const [row] = await rows("busy@example.invalid");
    await prepareScopedFoundingInvitation({ inquiryId: row.id, organizationKey: "busy-org", actorUserId: null, actorName: "x" });
    const url = `/api/platform-admin/inquiries/${row.id}/test-classification`;
    const refused = await api.send(url, mark("development"));
    assert.equal(refused.body.code, "test_record_has_commercial_activity");
    await assert.rejects(pool.query(
      `UPDATE sales_inquiries SET is_test_record = TRUE, test_classified_at = now(), test_classification_reason = 'x' WHERE id = $1`, [row.id]),
      /test_record_has_commercial_activity/);
    assert.equal((await rows("busy@example.invalid"))[0].is_test_record, false);
    assert.equal(await total("promotional_enrollments"), 1);
    assert.equal((await api.submit("consultant_partner", "mail@example.invalid")).status, 202);
    const [mail] = await rows("mail@example.invalid");
    for (const state of ["reserved", "pending", "sending", "deferred", "reconciliation_required"]) {
      const { rowCount } = await pool.query(`UPDATE notification_outbox SET state = $2 WHERE correlation_id = $1`, [`inquiry:${mail.id}`, state]);
      assert.equal(rowCount, 1);
      assert.equal((await api.send(`/api/platform-admin/inquiries/${mail.id}/test-classification`, mark("development"))).body.code,
        "test_record_has_commercial_activity", state);
    }
    assert.equal((await api.submit("enterprise", "won@example.invalid")).status, 202);
    const [won] = await rows("won@example.invalid");
    await pool.query(`UPDATE sales_inquiries SET status = 'won' WHERE id = $1`, [won.id]);
    assert.equal((await api.send(`/api/platform-admin/inquiries/${won.id}/test-classification`, mark("development"))).body.code,
      "test_record_has_commercial_activity");
  });
});

const PRODUCTION_BLOCKING: Array<[string, () => Promise<() => Promise<void>>]> = [
  ["readiness sign-off removed", async () => {
    setRateLimitEnvForTests({ ...PROD_ENV, PRODUCTION_WAITLIST_READINESS_VERIFIED: "false" });
    return async () => setRateLimitEnvForTests(PROD_ENV);
  }],
  ["protection secret invalid", async () => {
    setRateLimitEnvForTests({ ...PROD_ENV, PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "short" });
    return async () => setRateLimitEnvForTests(PROD_ENV);
  }],
  ...([
    ["audit immutability (0012)", "billing_audit_logs", "trg_billing_audit_logs_immutable"],
    ["marketing suppression (0013)", "sales_inquiries", "trg_sales_inquiries_marketing_suppression"],
    ["consent lifecycle (0014)", "sales_inquiries", "trg_sales_inquiries_withdrawal_suppresses"],
    ["test record guard (0015)", "sales_inquiries", "trg_sales_inquiries_test_record_guard"],
  ] as const).map(([name, table, trigger]): [string, () => Promise<() => Promise<void>>] => [name, async () => {
    await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    return async () => { await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`); };
  }]),
];

test("production: losing readiness or a protection closes all three open channels everywhere, and restoring reopens them", async () => {
  await withApp("production", async (api) => {
    await setChannels("production", ALL(true));
    const pricing = async () => (await api.get("/api/public/pricing")).body;
    const cards = async () => (await api.get("/api/platform-admin/inquiries")).body;
    for (const [index, [name, breakIt]] of PRODUCTION_BLOCKING.entries()) {
      await resetInquiryRateLimitsForTests();
      assert.deepEqual((await pricing()).inquiries, { foundingOpen: true, enterpriseOpen: true, consultantPartnerOpen: true }, name);
      const restore = await breakIt();
      try {
        const open = await pricing();
        assert.deepEqual(open.inquiries, { foundingOpen: false, enterpriseOpen: false, consultantPartnerOpen: false }, name);
        assert.equal(open.waitlist.foundingOpen, false, name);
        assert.equal(open.campaign.waitlistOpen, false, name);
        // A page loaded earlier still shows the forms: the endpoint refuses and stores nothing.
        const before = await total("sales_inquiries");
        for (const kind of CHANNELS) {
          const res = await api.submit(kind, `lost-${index}-${kind}@example.invalid`);
          assert.ok([403, 503].includes(res.status), `${name} ${kind} ${res.status}`);
        }
        assert.equal(await total("sales_inquiries"), before, name);
        const view = await cards();
        for (const card of view.channels) {
          assert.deepEqual([card.configuredOpen, card.effectiveOpen], [true, false], `${name} ${card.channel}`);
          assert.ok(card.blockers.length > 0, `${name} ${card.channel}`);
        }
        assert.equal(view.availability.publicWaitlistOpen, true, "the configured switch is preserved");
        assert.equal(view.availability.foundingWaitlistOpen, false);
        assert.equal(view.productionReadiness.ready, false, name);
        const report = (await api.get("/api/platform-admin/waitlist/availability")).body;
        assert.equal(report.availability.foundingWaitlistOpen, false);
        assert.equal(report.productionReadiness.ready, false);
        const overview = (await api.get("/api/platform-admin/promotions")).body;
        assert.equal(overview.foundingStatus.effectivePublicWaitlistOpen, false, name);
      } finally {
        await restore();
      }
      await resetInquiryRateLimitsForTests();
      for (const kind of CHANNELS) {
        assert.equal((await api.submit(kind, `back-${index}-${kind}@example.invalid`)).status, 202, `${name} restored ${kind}`);
      }
      assert.ok((await cards()).channels.every((c: any) => c.effectiveOpen && c.blockers.length === 0), name);
    }
  });
});

for (const [index, [name, breakIt]] of PRODUCTION_BLOCKING.entries()) {
  test(`production emergency closure works for all three channels: ${name}`, async () => {
    await withApp("production", async (api) => {
      await setChannels("production", ALL(true));
      const restore = await breakIt();
      try {
        for (const channel of ["enterprise", "consultant_partner"] as const) {
          assert.equal((await api.send(channelUrl(channel), change("production", false), { method: "PATCH" })).status, 200, channel);
        }
        const founding = await api.send("/api/platform-admin/waitlist/availability",
          { publicWaitlistOpen: false, expectedEnvironment: "production", reason: `Emergency close ${index}`, confirmChange: true },
          { method: "PATCH" });
        assert.equal(founding.status, 200);
      } finally {
        await restore();
      }
      const view = (await api.get("/api/platform-admin/inquiries")).body;
      assert.ok(view.channels.every((c: any) => !c.configuredOpen && !c.effectiveOpen));
    });
  });
}

test("development Founding Customer availability does not depend on production readiness", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    await pool.query(`ALTER TABLE billing_audit_logs DISABLE TRIGGER trg_billing_audit_logs_immutable`);
    try {
      assert.equal((await api.submit("founding_customer", "dev-ready@example.invalid")).status, 202);
      assert.equal((await api.get("/api/public/pricing")).body.inquiries.foundingOpen, true);
    } finally {
      await pool.query(`ALTER TABLE billing_audit_logs ENABLE TRIGGER trg_billing_audit_logs_immutable`);
    }
  });
});

test("held submissions stay listed and reviewable after classification removal, with no cap on unreviewed ones", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    assert.equal((await api.submit("enterprise", "held@example.invalid")).status, 202);
    const [row] = await rows("held@example.invalid");
    const url = `/api/platform-admin/inquiries/${row.id}/test-classification`;
    assert.equal((await api.send(url, mark("development"))).status, 200);
    assert.equal((await api.submit("enterprise", "held@example.invalid")).status, 202);
    assert.equal((await api.send(`${url}/remove`, mark("development"))).status, 200);
    // 250 unreviewed and 250 reviewed rows: all unreviewed are returned, reviewed ones are capped.
    await pool.query(
      `INSERT INTO inquiry_test_record_submissions (environment, inquiry_id, submission, reviewed_at)
       SELECT 'development', $1, '{}'::jsonb, CASE WHEN n > 250 THEN now() END FROM generate_series(1, 500) n`, [row.id]);
    const counts = (await api.get(`/api/platform-admin/inquiries/${row.id}`)).body.heldSubmissions;
    assert.deepEqual(counts, { pending: 251, reviewed: 250 });
    const summary = (await api.get("/api/platform-admin/inquiries/held-submissions")).body;
    assert.equal(summary.total, 251);
    assert.equal(summary.items[0].is_test_record, false);
    const oldest = (await api.get(`/api/platform-admin/inquiries/${row.id}/held-submissions`)).body.items[0];
    assert.equal(oldest.id, summary.items[0].id);
    assert.ok(oldest.submission.firstName, "the genuine submission is the oldest and still reachable");
    const found = (await api.get("/api/platform-admin/inquiries?view=all&q=held%40example.invalid")).body.inquiries;
    assert.ok(found.some((i: any) => i.id === row.id));
    const review = await api.send(`/api/platform-admin/inquiries/${row.id}/test-submissions/${oldest.id}/review`,
      { expectedEnvironment: "development", reason: "Reviewed after removal" });
    assert.equal(review.status, 200);
    assert.deepEqual((await rows("held@example.invalid"))[0].marketing_consent, row.marketing_consent);
  });
});

test("the verification script reports each failure and never passes the inquiry count", async () => {
  const read = (f: string) => fs.readFileSync(path.resolve(process.cwd(), "migrations/operator-only", f), "utf8");
  const client = await pool.connect();
  try {
    const verify = async (fingerprint?: string) => {
      await client.query("SAVEPOINT v");
      await client.query("SET LOCAL transaction_read_only = on");
      const sql = read("production_0015_verify.sql").replace("'PASTE_CAMPAIGN_FINGERPRINT_FROM_PREFLIGHT'", `'${fingerprint ?? "not-replaced"}'`);
      const result = (await client.query(sql)).rows as Array<{ check_name: string; check_type: string; passed: boolean | null; detail: string }>;
      await client.query("ROLLBACK TO SAVEPOINT v");
      return result;
    };
    await client.query("BEGIN");
    await client.query(`UPDATE billing_launch_state SET public_waitlist_open = false, public_registration_open = false,
      customer_checkout_enabled = false, live_billing_enabled = false, production_enforcement_enabled = false`);
    await client.query(`UPDATE public_inquiry_channels SET is_open = false`);
    await client.query(`UPDATE sales_inquiries SET is_test_record = false`);
    await client.query(`DELETE FROM inquiry_test_record_submissions`);
    await client.query(`ALTER TABLE inquiry_test_classification_events DISABLE TRIGGER USER`);
    await client.query(`DELETE FROM inquiry_test_classification_events`);
    await client.query(`ALTER TABLE inquiry_test_classification_events ENABLE TRIGGER USER`);
    const fingerprint = (await verify()).find((r) => r.check_name.startsWith("13"))!.detail;
    const baseline = await verify(fingerprint);
    const number = (r: { check_name: string }) => r.check_name.slice(0, 2);
    // This disposable database has a different name and table set from production.
    const environmental = new Set(["01", "02", "09"]);
    for (const r of baseline) {
      if (number(r) === "15") assert.deepEqual([r.check_type, r.passed], ["INFORMATION ONLY", null]);
      else {
        assert.equal(r.check_type, "AUTOMATED");
        if (!environmental.has(number(r))) assert.equal(r.passed, true, r.check_name);
      }
    }
    assert.equal(baseline.length, 15);
    const scenarios: Array<[string[], string]> = [
      [["13"], "UPDATE promotional_campaigns SET enrollment_enabled = NOT enrollment_enabled"],
      [["10", "12"], "UPDATE billing_launch_state SET public_waitlist_open = true"],
      [["12"], "UPDATE billing_launch_state SET public_registration_open = true"],
      [["12"], "UPDATE billing_launch_state SET customer_checkout_enabled = true"],
      [["12"], "UPDATE billing_launch_state SET live_billing_enabled = true"],
      [["12"], "UPDATE billing_launch_state SET production_enforcement_enabled = true"],
      [["11"], "UPDATE public_inquiry_channels SET is_open = true WHERE environment = 'production' AND channel = 'enterprise'"],
      [["14"], "UPDATE sales_inquiries SET is_test_record = true, test_classified_at = now(), test_classification_reason = 'x' WHERE id = (SELECT min(i.id) FROM sales_inquiries i WHERE NOT EXISTS (SELECT 1 FROM promotional_enrollments e WHERE e.inquiry_id = i.id) AND i.status = 'new' AND i.linked_workspace_id IS NULL AND i.qualification_status IS DISTINCT FROM 'invited')"],
      [["07"], "ALTER TABLE sales_inquiries DISABLE TRIGGER trg_sales_inquiries_channel_open"],
      [["08"], "ALTER TABLE billing_audit_logs DISABLE TRIGGER trg_billing_audit_logs_immutable"],
      [["05"], "DROP FUNCTION consent_lifecycle_0014_installed()"],
      [["03", "06"], "DROP FUNCTION inquiry_governance_0015_installed()"],
      [["03"], "CREATE SCHEMA stray; CREATE TABLE stray.public_inquiry_channels (id int)"],
      [["04"], "ALTER TABLE sales_inquiries DROP COLUMN test_classified_by_name"],
    ];
    for (const [expected, mutation] of scenarios) {
      await client.query("SAVEPOINT scenario");
      await client.query(mutation);
      const failed = (await verify(fingerprint)).filter((r) => r.passed === false).map(number).filter((n) => !environmental.has(n));
      assert.deepEqual(failed, expected, mutation);
      await client.query("ROLLBACK TO SAVEPOINT scenario");
    }
    assert.equal((await verify()).find((r) => number(r) === "13")!.passed, false, "an unreplaced baseline never passes");
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

test("the production deployment script embeds the reviewed migration byte for byte", () => {
  const read = (f: string) => fs.readFileSync(path.resolve(process.cwd(), "migrations", f), "utf8");
  const deploy = read("operator-only/production_0015_deploy.sql");
  assert.equal(deploy.split("$pbc_m0015$")[1], read("0015_phase6g12f6a2_inquiry_controls_and_test_records.sql"));
  assert.ok(!/^\s*(BEGIN|COMMIT);/m.test(deploy.replace(deploy.split("$pbc_m0015$")[1], "")));
  for (const file of ["operator-only/production_0015_verify.sql", "operator-only/production_0015_preflight.sql"]) {
    assert.ok(!/query_to_xml|\bEXECUTE \$|\bINSERT |\bUPDATE |\bDELETE |\b(BEGIN|COMMIT);/.test(read(file)), file);
  }
});

// Keep last: removes migration 0015 from this suite's disposable database.
test("without migration 0015 the new channels are closed, records stay listed and classification is unavailable", async () => {
  await withApp("development", async (api) => {
    await setChannels("development", ALL(true));
    await pool.query(`
      DROP TRIGGER trg_sales_inquiries_channel_open ON sales_inquiries;
      DROP TRIGGER trg_sales_inquiries_test_record_guard ON sales_inquiries;
      DROP TRIGGER trg_promotional_enrollments_test_record_guard ON promotional_enrollments;
      DROP FUNCTION inquiry_governance_0015_installed();
      DROP TABLE public_inquiry_channels, inquiry_test_classification_events, inquiry_test_record_submissions;
      ALTER TABLE sales_inquiries DROP COLUMN is_test_record, DROP COLUMN test_classified_at,
        DROP COLUMN test_classified_by_user_id, DROP COLUMN test_classified_by_name, DROP COLUMN test_classification_reason;`);
    assert.equal((await api.submit("enterprise", "nomig@example.invalid")).status, 403);
    assert.equal((await api.submit("consultant_partner", "nomig@example.invalid")).status, 403);
    assert.equal((await api.submit("founding_customer", "nomig-f@example.invalid")).status, 202);
    const list = await api.get("/api/platform-admin/inquiries");
    assert.equal(list.status, 200);
    assert.equal(list.body.inquiryGovernanceReady, false);
    assert.ok(list.body.inquiries.length > 0);
    assert.equal(list.body.testRecordCount, 0);
    const res = await api.send(`/api/platform-admin/inquiries/${list.body.inquiries[0].id}/test-classification`, mark("development"));
    assert.equal(res.status, 503);
    assert.equal((await api.send("/api/platform-admin/inquiries/export", { exportProfile: "operational" })).status, 200);
  });
});
