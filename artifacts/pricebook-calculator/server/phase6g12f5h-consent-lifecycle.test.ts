import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { createServer } from "node:http";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  PUBLIC_WAITLIST_DISCLOSURE_VERSION,
  marketingSuppressionEmailHash,
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";
import { getConsentLifecycleReady } from "./consentLifecycle";
import { marketingExportBody } from "./consentTestSupport";

async function withApp(run: (api: Api) => Promise<void>) {
  await initializeBillingFoundation();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = TRUE WHERE id = 1`);
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  });
  await resetInquiryRateLimitsForTests();
  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json({ limit: "1mb" }));
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    const age = req.headers["x-test-stale-auth"] ? 3600 : 30;
    req.session = { platformCsrf: "csrf-h" };
    req.auth = Object.assign(() => ({
      tokenType: "session_token", isAuthenticated: Boolean(role), userId: role ? `user_${role}` : null,
      sessionId: "sess_h", sessionClaims: { auth_time: Math.floor(Date.now() / 1000) - age, fva: age > 600 ? [60, 60] : [0, 0] },
    }), { [Symbol.for("@clerk/express.auth")]: true });
    req.isAuthenticated = () => Boolean(role);
    req.user = role
      ? { id: null, name: role, email: `${role}@example.invalid`, platformRole: "super_admin", appStatus: "active", isPlatformOwner: role === "owner" }
      : undefined;
    next();
  });
  registerSalesInquiries(app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = (extra: Record<string, string> = {}) => ({
    "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-h", origin: base, ...extra,
  });
  const send = (url: string, body: unknown, extra: Record<string, string> = {}, method = "POST") =>
    fetch(`${base}${url}`, { method, headers: headers(extra), body: JSON.stringify(body) });
  try {
    await run({
      base,
      headers,
      admin: (p, body, extra, method) => send(`/api/platform-admin/${p}`, body, extra, method),
      submit: (email, company, inquiryType = "enterprise") =>
        send("/api/public/inquiries", {
          inquiryType, firstName: "Sam", lastName: "Synthetic", businessEmail: email, companyName: company,
          requirements: "Synthetic lifecycle submission", contactConsent: true, marketingConsent: true,
          ...(inquiryType === "enterprise" ? { tenantCountLabel: "5–10 locations" } : { currentClientTenants: 3 }),
        }),
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
}
interface Api {
  base: string;
  headers: (extra?: Record<string, string>) => Record<string, string>;
  admin: (path: string, body: unknown, extra?: Record<string, string>, method?: string) => Promise<Response>;
  submit: (email: string, company: string, inquiryType?: string) => Promise<Response>;
}

let seq = 0;
async function seed(email: string, o: { type?: string; env?: string; status?: string; stage?: string | null; company?: string } = {}) {
  const { rows: [row] } = await pool.query(
    `INSERT INTO sales_inquiries (environment, inquiry_type, status, qualification_status, first_name, last_name, business_email,
       company_name, requirements, contact_consent, marketing_consent, consent_recorded_at, disclosure_version, dedup_hash)
     VALUES ($1,$2,$3,COALESCE($4,'pending_review'),'Sam','Synthetic',$5,$6,'Scope',true,true,now() - interval '3 days','synthetic-v0',$7) RETURNING id`,
    [o.env ?? "development", o.type ?? "enterprise", o.status ?? "new", o.stage ?? null, email, o.company ?? "Synthetic Co", `h-${++seq}`],
  );
  return row.id as number;
}
const get = async (id: number) => (await pool.query(`SELECT * FROM sales_inquiries WHERE id = $1`, [id])).rows[0];
const suppression = async (email: string, env = "development") =>
  (await pool.query(`SELECT * FROM marketing_consent_suppressions WHERE environment = $1 AND email_hash = $2`, [env, marketingSuppressionEmailHash(email)])).rows[0];
const withdrawBody = { reason: "Verified withdrawal", verificationMethod: "email_reply_verified" };
const reconsentBody = (email: string, over: object = {}) => ({
  email, requestedAt: new Date().toISOString(), requestChannel: "email_from_address", requestReference: "REQ-0001",
  verificationMethod: "email_reply_verified", disclosureVersion: PUBLIC_WAITLIST_DISCLOSURE_VERSION,
  scope: "email_marketing", reason: "Prospect asked again", confirmProspectRequested: true, ...over,
});

test("inquiry withdrawal suppresses marketing for all three types atomically, in one environment only", async () => {
  await withApp(async ({ admin }) => {
    assert.equal(await getConsentLifecycleReady(), true);
    for (const type of ["founding_customer", "enterprise", "consultant_partner"]) {
      const email = `all-${type}@example.invalid`;
      const id = await seed(email, { type, status: "contacted" });
      const sibling = await seed(` ${email.toUpperCase()} `, { company: "Other Co" });
      const prod = await seed(email, { env: "production" });
      await pool.query(`INSERT INTO notification_suppression_list (recipient_hash, reason) VALUES ($1, 'bounce') ON CONFLICT DO NOTHING`, [marketingSuppressionEmailHash(email)]);
      const before = await get(id);
      assert.equal((await admin(`inquiries/${id}/record-inquiry-withdrawal`, withdrawBody)).status, 200, type);
      const after = await get(id);
      assert.equal(after.marketing_consent, false);
      assert.equal(after.original_marketing_consent, true);
      assert.deepEqual(after.consent_recorded_at, before.consent_recorded_at);
      assert.equal(after.disclosure_version, "synthetic-v0");
      assert.equal(after.status, "contacted", "sales history is preserved");
      assert.equal((await get(sibling)).marketing_consent, false);
      assert.equal((await get(prod)).marketing_consent, true);
      assert.equal(await suppression(email, "production"), undefined);
      const { rows } = await pool.query(`SELECT new_status FROM sales_inquiry_audit WHERE inquiry_id = $1 ORDER BY id`, [id]);
      assert.deepEqual(rows.map((r) => r.new_status), ["marketing_consent_withdrawn", "inquiry_withdrawal_recorded"]);
      const events = await pool.query(`SELECT event_type FROM consent_lifecycle_events WHERE inquiry_id = $1 ORDER BY id`, [id]);
      assert.deepEqual(events.rows.map((r) => r.event_type), ["marketing_withdrawn", "inquiry_withdrawn"]);
    }
  });
});

test("marketing withdrawal and lost or declined outcomes never withdraw or lock an inquiry", async () => {
  await withApp(async ({ admin }) => {
    const id = await seed("mkt-only@example.invalid", { status: "qualified" });
    assert.equal((await admin(`inquiries/${id}/withdraw-marketing-consent`, { reason: "Opt out" })).status, 200);
    assert.equal((await get(id)).status, "qualified");
    assert.equal((await get(id)).inquiry_withdrawn_at, null);
    assert.equal((await admin(`inquiries/${id}`, { status: "proposal_sent" }, {}, "PATCH")).status, 200);

    const lost = await seed("lost-h@example.invalid", { status: "lost" });
    const declined = await seed("declined-h@example.invalid", { type: "founding_customer", status: "lost", stage: "declined" });
    for (const row of [lost, declined]) {
      assert.equal((await get(row)).marketing_consent, true);
      assert.equal((await admin(`inquiries/${row}/reopen`, { reason: "Not withdrawn", confirmReopen: true })).status, 409);
    }
    assert.equal((await admin(`inquiries/${lost}`, { status: "contacted" }, {}, "PATCH")).status, 200);
  });
});

test("withdrawn prospects cannot advance; owner reopen returns to review without restoring anything", async () => {
  await withApp(async ({ admin, submit }) => {
    const email = "reopen@example.invalid";
    const id = await seed(email, { type: "founding_customer", status: "proposal_sent", stage: "approved" });
    const enrollments = async () => (await pool.query(`SELECT COUNT(*)::int n FROM promotional_enrollments`)).rows[0].n;
    const before = await enrollments();
    assert.equal((await admin(`inquiries/${id}/record-inquiry-withdrawal`, withdrawBody)).status, 200);
    const blocked = await admin(`inquiries/${id}`, { acquisitionStage: "qualified", reason: "Trying to advance" }, {}, "PATCH");
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, "inquiry_withdrawn");
    // Database backstop holds for writers that know nothing about withdrawal.
    await assert.rejects(() => pool.query(`UPDATE sales_inquiries SET status = 'won' WHERE id = $1`, [id]), /inquiry_withdrawn_pipeline_locked/);
    assert.equal((await admin(`inquiries/${id}/notes`, { note: "Notes stay available" })).status, 201);

    const request = await (await admin(`inquiries/${id}/privacy-requests`, { requestType: "inquiry_withdrawal", reason: "Withdrawal request" })).json();
    const requestId = request.request?.id ?? request.privacyRequest?.id ?? request.id;
    const body = { reason: "Prospect asked to resume", confirmReopen: true };
    assert.equal((await admin(`inquiries/${id}/reopen`, body, { "x-test-role": "admin2" })).status, 403);
    assert.equal((await admin(`inquiries/${id}/reopen`, body, { "x-platform-csrf": "wrong" })).status, 403);
    assert.ok([401, 403].includes((await admin(`inquiries/${id}/reopen`, body, { "x-test-stale-auth": "1" })).status));
    assert.equal((await admin(`inquiries/${id}/reopen`, { confirmReopen: true })).status, 400);
    assert.equal((await admin(`inquiries/${id}/reopen`, body)).status, 200);

    const row = await get(id);
    assert.equal(row.qualification_status, "under_review");
    for (const status of ["verified", "completed"]) {
      const res = await admin(`inquiries/${id}/privacy-requests/${requestId}`, { status, reason: "Processing request" }, {}, "PATCH");
      if (status === "completed") assert.equal((await res.json()).code, "fulfillment_precondition_unmet");
      else assert.equal(res.status, 200);
    }
    assert.equal(row.marketing_consent, false);
    assert.ok(row.inquiry_withdrawn_at && row.inquiry_reopened_at);
    assert.equal((await suppression(email)).reconsented_at, null);
    assert.equal(await enrollments(), before);
    assert.equal((await admin(`inquiries/${id}`, { acquisitionStage: "qualified", reason: "Reviewed again" }, {}, "PATCH")).status, 200);

    // A second withdrawal keeps the first in the append-only log.
    assert.equal((await admin(`inquiries/${id}/record-inquiry-withdrawal`, withdrawBody)).status, 200);
    const { rows } = await pool.query(`SELECT event_type, details FROM consent_lifecycle_events WHERE inquiry_id = $1 ORDER BY id`, [id]);
    assert.equal(rows.filter((r) => r.event_type === "inquiry_withdrawn").length, 2);
    assert.ok(rows.find((r) => r.event_type === "inquiry_reopened").details.withdrawal.withdrawnAt);
    await assert.rejects(() => pool.query(`DELETE FROM consent_lifecycle_events WHERE inquiry_id = $1`, [id]), /consent_evidence_immutable/);
    await assert.rejects(() => pool.query(`UPDATE consent_lifecycle_events SET reason = 'x' WHERE inquiry_id = $1`, [id]), /consent_evidence_immutable/);

    // Duplicate public submissions never reopen or restore.
    await resetInquiryRateLimitsForTests();
    assert.equal((await submit("dup-wd@example.invalid", "Dup Co")).status, 202);
    const { rows: [dup] } = await pool.query(`SELECT id FROM sales_inquiries WHERE business_email = 'dup-wd@example.invalid'`);
    assert.equal((await admin(`inquiries/${dup.id}/record-inquiry-withdrawal`, withdrawBody)).status, 200);
    assert.equal((await submit("dup-wd@example.invalid", "Dup Co")).status, 202);
    const d = await get(dup.id);
    assert.equal(d.duplicate_submission_count, 1);
    assert.equal(d.inquiry_reopened_at, null);
    assert.equal(d.marketing_consent, false);
  });
});

test("email correction suppresses both addresses, never carries consent, and is owner-only", async () => {
  await withApp(async ({ admin, submit }) => {
    const oldEmail = "old-addr@example.invalid";
    const newEmail = "new-addr@example.invalid";
    const id = await seed(oldEmail);
    const sibling = await seed(newEmail, { company: "Sibling Co" });
    const prod = await seed(newEmail, { env: "production" });
    await admin(`inquiries/${id}/withdraw-marketing-consent`, { reason: "Opt out" });
    const body = { newEmail, verificationMethod: "owner_direct_verification", reason: "Verified correction", confirmCorrection: true };
    assert.equal((await admin(`inquiries/${id}/correct-email`, body, { "x-test-role": "admin2" })).status, 403);
    assert.equal((await admin(`inquiries/${id}/correct-email`, { ...body, confirmCorrection: false })).status, 400);
    assert.equal((await admin(`inquiries/${id}/correct-email`, body)).status, 200);

    assert.equal((await get(id)).business_email, newEmail);
    assert.equal((await get(id)).marketing_consent, false);
    assert.equal((await get(id)).original_marketing_consent, true);
    assert.equal((await get(sibling)).marketing_consent, false);
    assert.equal((await get(prod)).marketing_consent, true);
    assert.ok(await suppression(oldEmail));
    assert.ok(await suppression(newEmail));
    const { rows: audit } = await pool.query(`SELECT details::text FROM platform_audit_logs WHERE action = 'prospect.email_corrected'`);
    assert.equal(audit.some((r) => r.details.includes("@")), false);
    await resetInquiryRateLimitsForTests();
    for (const email of [oldEmail, newEmail]) assert.equal((await submit(email, "After Correction Co")).status, 202);
    const { rows } = await pool.query(`SELECT marketing_consent FROM sales_inquiries WHERE company_name = 'After Correction Co'`);
    assert.deepEqual(rows.map((r) => r.marketing_consent), [false, false]);

    // An unsuppressed correction still withholds consent from the new address.
    const clean = await seed("clean-old@example.invalid");
    assert.equal((await admin(`inquiries/${clean}/correct-email`, { ...body, newEmail: "clean-new@example.invalid" })).status, 200);
    assert.equal((await get(clean)).marketing_consent, false);
    assert.equal((await get(clean)).marketing_consent_withdrawn_at, null);
  });
});

test("concurrent corrections and submissions cannot bypass suppression or deadlock", async () => {
  await withApp(async ({ admin, submit }) => {
    for (let n = 0; n < 4; n++) {
      await resetInquiryRateLimitsForTests();
      const a = `swap-a-${n}@example.invalid`;
      const b = `swap-b-${n}@example.invalid`;
      const one = await seed(a, { company: "One" });
      const two = await seed(b, { company: "Two" });
      await admin(`inquiries/${one}/withdraw-marketing-consent`, { reason: "Opt out" });
      const fix = (id: number, newEmail: string) =>
        admin(`inquiries/${id}/correct-email`, { newEmail, verificationMethod: "email_reply_verified", reason: "Concurrent fix", confirmCorrection: true });
      const results = await Promise.all([fix(one, b), fix(two, a), submit(a, "Racer A"), submit(b, "Racer B")]);
      for (const r of results) assert.ok([200, 202].includes(r.status), `status ${r.status}`);
      const { rows } = await pool.query(`SELECT marketing_consent FROM sales_inquiries WHERE business_email IN ($1, $2)`, [a, b]);
      assert.equal(rows.length, 4);
      assert.ok(rows.every((r) => r.marketing_consent === false));
    }
  });
});

test("reconsent needs a new verified prospect request and preserves withdrawal and transactional suppression", async () => {
  await withApp(async ({ admin, submit }) => {
    const email = "reconsent@example.invalid";
    const id = await seed(email);
    const sibling = await seed(email, { company: "Sibling" });
    const hash = marketingSuppressionEmailHash(email);
    await pool.query(`INSERT INTO notification_suppression_list (recipient_hash, reason) VALUES ($1, 'complaint')`, [hash]);
    const post = (body: object, extra = {}) => admin(`inquiries/${id}/marketing-reconsent`, body, extra);
    assert.equal((await post(reconsentBody(email))).status, 409, "nothing to lift");
    await admin(`inquiries/${id}/record-inquiry-withdrawal`, withdrawBody);
    assert.equal((await post(reconsentBody(email))).status, 409, "withdrawn inquiry must be reopened first");
    await admin(`inquiries/${id}/reopen`, { reason: "Resume", confirmReopen: true });
    const withdrawnAt = (await get(id)).marketing_consent_withdrawn_at;

    // Database backstop: no lifting without evidence.
    await assert.rejects(() => pool.query(`UPDATE marketing_consent_suppressions SET reconsented_at = now() WHERE email_hash = $1`, [hash]), /reconsent_evidence_required/);
    assert.equal((await post(reconsentBody(email), { "x-test-role": "admin2" })).status, 403);
    assert.ok([401, 403].includes((await post(reconsentBody(email), { "x-test-stale-auth": "1" })).status));
    assert.equal((await post(reconsentBody(email), { "x-platform-csrf": "no" })).status, 403);
    for (const over of [
      { requestChannel: "admin_preference" }, { verificationMethod: "authenticated_admin_review" },
      { disclosureVersion: "old" }, { confirmProspectRequested: false }, { requestReference: "a b" }, { requestedAt: undefined },
    ]) assert.equal((await post(reconsentBody(email, over))).status, 400, JSON.stringify(over));
    assert.equal((await post(reconsentBody("other@example.invalid"))).status, 409);
    assert.equal((await post(reconsentBody(email, { requestedAt: "2020-01-01T00:00:00.000Z" }))).status, 409);
    assert.equal((await submit(email, "Checkbox Co")).status, 202);
    assert.equal((await suppression(email)).reconsented_at, null, "a checkbox never lifts suppression");

    assert.equal((await post(reconsentBody(email))).status, 200);
    const row = await get(id);
    assert.equal(row.marketing_consent, true);
    assert.deepEqual(row.marketing_consent_withdrawn_at, withdrawnAt);
    assert.equal((await get(sibling)).marketing_consent, false, "scope is the verified inquiry only");
    assert.ok((await suppression(email)).reconsented_at);
    assert.equal((await pool.query(`SELECT 1 FROM notification_suppression_list WHERE recipient_hash = $1`, [hash])).rowCount, 1);
    await assert.rejects(() => pool.query(`DELETE FROM marketing_reconsent_records`), /consent_evidence_immutable/);

    // Withdrawing again takes a fresh timestamp and suppresses once more.
    await admin(`inquiries/${id}/withdraw-marketing-consent`, { reason: "Opt out again" });
    const again = await get(id);
    assert.equal(again.marketing_consent, false);
    assert.ok(again.marketing_consent_withdrawn_at > withdrawnAt);
    assert.equal(again.marketing_reconsented_at, null);
  });
});

test("marketing export is blocked until reconciliation, and a simulated restore is caught and repaired", async () => {
  await withApp(async ({ admin, base, headers }) => {
    const email = "restore@example.invalid";
    const id = await seed(email);
    await seed("still-opted-in@example.invalid");
    const exportWith = (body: string | object) =>
      fetch(`${base}/api/platform-admin/inquiries/export`, { method: "POST", headers: headers(), body: typeof body === "string" ? body : JSON.stringify(body) });
    assert.equal((await exportWith({ exportProfile: "marketing" })).status, 409);
    await admin(`inquiries/${id}/withdraw-marketing-consent`, { reason: "Opt out" });
    const manifest = await (await admin("marketing-recovery/manifest", {})).json();
    assert.equal(JSON.stringify(manifest).includes("@"), false);
    assert.equal((await exportWith({ exportProfile: "marketing", recoveryManifest: manifest })).status, 409, "no approval yet");
    const reconcile = (over: object = {}) =>
      admin("marketing-recovery/reconcile", { manifest, reason: "Reconcile", confirmReconciliation: true, ...over });
    assert.equal((await admin("marketing-recovery/reconcile", { manifest, reason: "Reconcile", confirmReconciliation: true }, { "x-test-role": "admin2" })).status, 403);
    assert.equal((await reconcile({ manifest: { ...manifest, entries: [] } })).status, 400, "tampered file");
    assert.equal((await reconcile()).status, 200);
    assert.equal((await exportWith({ exportProfile: "marketing", recoveryManifest: manifest })).status, 200);

    // Simulate a restore to before the withdrawal: the database itself now believes all is well.
    await pool.query(`ALTER TABLE marketing_consent_suppressions DISABLE TRIGGER trg_marketing_consent_suppressions_no_delete`);
    await pool.query(`DELETE FROM marketing_consent_suppressions WHERE email_hash = $1`, [marketingSuppressionEmailHash(email)]);
    await pool.query(`ALTER TABLE marketing_consent_suppressions ENABLE TRIGGER trg_marketing_consent_suppressions_no_delete`);
    await pool.query(`UPDATE sales_inquiries SET marketing_consent = TRUE, marketing_consent_withdrawn_at = NULL WHERE id = $1`, [id]);

    const blocked = await exportWith({ exportProfile: "marketing", recoveryManifest: manifest });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, "reconciliation_required");
    assert.equal((await reconcile()).status, 409, "restoring is an explicit choice");
    assert.equal((await reconcile({ restoreMissing: true })).status, 200);
    assert.equal((await get(id)).marketing_consent, false);
    const csv = await (await exportWith({ exportProfile: "marketing", recoveryManifest: manifest })).text();
    assert.equal(csv.includes(email), false);
    assert.ok(csv.includes("still-opted-in@example.invalid"));

    const other = await seed("later-optout@example.invalid");
    await admin(`inquiries/${other}/withdraw-marketing-consent`, { reason: "Later opt out" });
    assert.equal((await (await exportWith({ exportProfile: "marketing", recoveryManifest: manifest })).json()).code, "recovery_manifest_outdated");
    assert.equal((await exportWith(await marketingExportBody(base, headers()))).status, 200);
    const { rows } = await pool.query(`SELECT 1 FROM platform_audit_logs WHERE action = 'marketing_recovery.reconciliation_approved'`);
    assert.ok(rows.length >= 3);
  });
});

test("migration 0014 applies to 0013-era data, reruns safely, and incomplete installs fail closed", async () => {
  await withApp(async ({ admin, base, headers }) => {
    const sql = fs.readFileSync(path.resolve(process.cwd(), "migrations/0014_phase6g12f5h_consent_lifecycle.sql"), "utf8");
    const email = "era-0013@example.invalid";
    await pool.query(`ALTER TABLE sales_inquiries DISABLE TRIGGER trg_sales_inquiries_withdrawal_suppresses`);
    const id = await seed(email);
    await pool.query(`UPDATE sales_inquiries SET inquiry_withdrawn_at = now() - interval '1 day' WHERE id = $1`, [id]);

    const exported = await fetch(`${base}/api/platform-admin/inquiries/export`, { method: "POST", headers: headers(), body: JSON.stringify({ exportProfile: "marketing" }) });
    assert.equal(exported.status, 503);
    assert.equal((await admin(`inquiries/${id}/reopen`, { reason: "Partial schema", confirmReopen: true })).status, 503);
    assert.equal((await admin(`inquiries/${id}`, { status: "won" }, {}, "PATCH")).status, 409, "still locked while partial");

    await pool.query(sql);
    assert.equal(await getConsentLifecycleReady(), true);
    const after = await get(id);
    assert.equal(after.marketing_consent, false);
    assert.equal(after.original_marketing_consent, true);
    assert.equal(after.disclosure_version, "synthetic-v0");
    const first = await suppression(email);
    await pool.query(sql);
    assert.deepEqual(await suppression(email), first);
    const { rows } = await pool.query(
      `SELECT tgname FROM pg_trigger WHERE tgname IN ('trg_platform_audit_logs_immutable','trg_billing_audit_logs_immutable',
         'trg_sales_inquiries_marketing_suppression','trg_marketing_consent_suppressions_no_delete') AND tgenabled = 'O'`);
    assert.equal(rows.length, 4);
  });
});
