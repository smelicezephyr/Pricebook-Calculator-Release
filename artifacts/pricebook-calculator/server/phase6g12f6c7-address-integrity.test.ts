import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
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
import { compareManifest } from "./consentLifecycle";
import { marketingExportBody } from "./consentTestSupport";
import { transform } from "esbuild";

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
          inquiryType, acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, firstName: "Sam", lastName: "Synthetic", businessEmail: email, companyName: company,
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


type Name = "reconsent" | "correct" | "withdraw";
const KINDS = ["record-inquiry-withdrawal", "withdraw-marketing-consent"] as const;
type Kind = (typeof KINDS)[number];
const ORDERS: Name[][] = [
  ["reconsent", "correct", "withdraw"], ["reconsent", "withdraw", "correct"], ["correct", "reconsent", "withdraw"],
  ["correct", "withdraw", "reconsent"], ["withdraw", "reconsent", "correct"], ["withdraw", "correct", "reconsent"],
];
const marketingBody = { reason: "Verified opt out" };
const correctionBody = (newEmail: string) => ({ newEmail, verificationMethod: "email_reply_verified", reason: "Verified correction", confirmCorrection: true });

async function waitForBlocked(n: number) {
  for (let i = 0; i < 400; i++) {
    const { rows: [r] } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (r.n >= n) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.fail(`request ${n} never reached a lock`);
}

/**
 * Starts the requests one at a time while the inquiry row is held, so each is known to be waiting before the next
 * starts, then releases them. The database grants the waiting locks in that order.
 */
async function inOrder(id: number, requests: Array<() => Promise<Response>>) {
  const gate = await pool.connect();
  const started: Promise<Response>[] = [];
  try {
    await gate.query("BEGIN");
    await gate.query("SELECT 1 FROM sales_inquiries WHERE id = $1 FOR UPDATE", [id]);
    for (const request of requests) {
      started.push(request());
      await waitForBlocked(started.length);
    }
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
  return Promise.all(started.map(async (p) => { const r = await p; return { status: r.status, body: await r.json() }; }));
}

const events = async (id: number) => (await pool.query("SELECT event_type, details FROM consent_lifecycle_events WHERE inquiry_id = $1 ORDER BY id", [id])).rows;
const audits = async (id: number) => (await pool.query("SELECT new_status FROM sales_inquiry_audit WHERE inquiry_id = $1 ORDER BY id", [id])).rows.map((r) => r.new_status);
const active = async (email: string) => { const s = await suppression(email); return Boolean(s) && s.reconsented_at === null; };

/** The same end state is required whichever of the three is served first. */
async function assertWithdrawn(kind: Kind, id: number, email: string, next: string, bystander: any, label: string) {
  const row = await get(id);
  assert.equal(row.business_email, next, `${label}: correction applied`);
  assert.equal(row.marketing_consent, false, `${label}: consent`);
  assert.equal(row.original_marketing_consent, true, `${label}: original consent`);
  assert.equal(row.disclosure_version, "synthetic-v0", `${label}: original evidence`);
  assert.equal(Boolean(row.inquiry_withdrawn_at), kind === "record-inquiry-withdrawal", `${label}: inquiry state`);
  assert.equal(await active(email), true, `${label}: previous address suppressed`);
  assert.equal(await active(next), true, `${label}: corrected address suppressed`);
  const types = (await events(id)).map((e) => e.event_type);
  assert.equal(types.filter((t) => t === "email_corrected").length, 1, label);
  assert.equal(types.filter((t) => t === "inquiry_withdrawn").length, kind === "record-inquiry-withdrawal" ? 1 : 0, label);
  assert.ok(types.filter((t) => t === "marketing_reconsented").length <= 1, label);
  assert.equal((await audits(id)).filter((s) => s === "inquiry_withdrawal_recorded").length, kind === "record-inquiry-withdrawal" ? 1 : 0, label);
  assert.deepEqual(await get(bystander.id), bystander, `${label}: unrelated prospect`);
}

async function prepare(admin: Api["admin"], tag: string) {
  const email = `${tag}@example.invalid`, next = `${tag}-new@example.invalid`;
  const id = await seed(email, { company: tag });
  assert.equal((await admin(`inquiries/${id}/withdraw-marketing-consent`, marketingBody)).status, 200);
  const requests = (kind: Kind) => ({
    reconsent: () => admin(`inquiries/${id}/marketing-reconsent`, reconsentBody(email)),
    correct: () => admin(`inquiries/${id}/correct-email`, correctionBody(next)),
    withdraw: () => admin(`inquiries/${id}/${kind}`, kind === "record-inquiry-withdrawal" ? withdrawBody : marketingBody),
  });
  return { id, email, next, requests };
}

// Phase 6G.12F.6C.1A.7 investigation. "FINDING" tests state the required behaviour and fail until an approved
// fix lands. "CONTROL" tests must keep passing. "OBSERVED" tests record current behaviour for the design review.

const bodyFor = (kind: Kind) => (kind === "record-inquiry-withdrawal" ? withdrawBody : marketingBody);
const correct = async (admin: Api["admin"], id: number, to: string) =>
  assert.equal((await admin(`inquiries/${id}/correct-email`, correctionBody(to))).status, 200);
const byEmail = async (email: string, company: string) =>
  (await pool.query("SELECT * FROM sales_inquiries WHERE lower(business_email) = $1 AND company_name = $2", [email, company])).rows[0];

/** A typed B's address by mistake, it was corrected, then B (the real owner) signed up and opted in. */
async function mistypedThenOwnerJoins(api: Api, tag: string) {
  const shared = `${tag}-owner@example.invalid`, right = `${tag}-a@example.invalid`;
  const a = await seed(shared, { company: `A ${tag}` });
  await correct(api.admin, a, right);
  assert.ok((await api.submit(shared, `B ${tag}`)).ok);
  const b = await byEmail(shared, `B ${tag}`);
  assert.equal(b.marketing_consent, true, "B's own consent before anyone withdraws");
  return { a, b, shared, right };
}

for (const kind of KINDS) {
  test(`FINDING 1: ${kind} from a stale screen leaves the other owner of the old address alone`, async () => {
    await withApp(async (api) => {
      const s = await mistypedThenOwnerJoins(api, `stale-${kind}`);
      const res = await api.admin(`inquiries/${s.a}/${kind}`, { ...bodyFor(kind), expectedEmail: s.shared });
      assert.equal(res.status, 200);
      assert.equal((await get(s.a)).marketing_consent, false);
      assert.equal(await active(s.right), true);
      assert.equal((await get(s.b.id)).marketing_consent, true, "B lost consent through A's withdrawal");
      assert.equal(await active(s.shared), false, "B's address was suppressed");
    });
  });

  test(`FINDING 1: ${kind} arriving during a correction leaves the other owner of the old address alone`, async () => {
    await withApp(async ({ admin }) => {
      const shared = `race-${kind}-owner@example.invalid`, right = `race-${kind}-a@example.invalid`;
      const a = await seed(shared, { company: `A race ${kind}` }), b = await seed(shared, { company: `B race ${kind}` });
      const results = await inOrder(a, [
        () => admin(`inquiries/${a}/correct-email`, correctionBody(right)),
        () => admin(`inquiries/${a}/${kind}`, bodyFor(kind)),
      ]);
      assert.deepEqual(results.map((r) => r.status), [200, 200]);
      assert.equal(await active(right), true);
      assert.equal((await get(b)).marketing_consent, true, "B lost consent through A's withdrawal");
    });
  });

  test(`FINDING 1: an owner who signs up after A's stale ${kind} can still opt in`, async () => {
    await withApp(async ({ admin, submit }) => {
      const shared = `later-${kind}-owner@example.invalid`, right = `later-${kind}-a@example.invalid`;
      const a = await seed(shared, { company: `A later ${kind}` });
      await correct(admin, a, right);
      assert.equal((await admin(`inquiries/${a}/${kind}`, { ...bodyFor(kind), expectedEmail: shared })).status, 200);
      assert.ok((await submit(shared, `B later ${kind}`)).ok);
      assert.equal((await byEmail(shared, `B later ${kind}`)).marketing_consent, true);
    });
  });

  test(`CONTROL: ${kind} still suppresses every inquiry at a genuinely shared current address`, async () => {
    await withApp(async ({ admin, submit }) => {
      const email = `mailbox-${kind}@example.invalid`;
      const a = await seed(email, { company: `A box ${kind}` }), b = await seed(email, { company: `B box ${kind}` });
      assert.equal((await admin(`inquiries/${a}/${kind}`, bodyFor(kind))).status, 200);
      assert.equal(await active(email), true);
      assert.equal((await get(b)).marketing_consent, false);
      assert.ok((await submit(email, `C box ${kind}`)).ok);
      assert.equal((await byEmail(email, `C box ${kind}`)).marketing_consent, false);
    });
  });

  test(`OBSERVED: ${kind} after two corrections reaches the seen and current addresses, not the one between`, async () => {
    await withApp(async ({ admin }) => {
      const [x, y, z] = ["x", "y", "z"].map((n) => `chain-${n}-${kind}@example.invalid`);
      const a = await seed(x, { company: `chain ${kind}` });
      await correct(admin, a, y);
      await correct(admin, a, z);
      assert.equal((await get(a)).marketing_consent, false, "a correction never grants permission");
      assert.equal((await admin(`inquiries/${a}/${kind}`, { ...bodyFor(kind), expectedEmail: x })).status, 200);
      assert.deepEqual([await active(x), await active(y), await active(z)], [true, false, true]);
    });
  });
}

test("FINDING 2: a matching 12-character prefix alone does not prove an address was on the inquiry", async () => {
  await withApp(async ({ admin }) => {
    const current = "prefix-current@example.invalid", stranger = "prefix-stranger@example.invalid";
    const a = await seed(current, { company: "prefix" }), b = await seed(stranger, { company: "stranger" });
    // Stands in for a prefix collision: evidence that matches the stranger only in its first 12 characters.
    await pool.query(
      `INSERT INTO consent_lifecycle_events (environment, inquiry_id, event_type, actor_name, reason, details)
       VALUES ('development', $1, 'email_corrected', 'synthetic', 'Synthetic collision', $2::jsonb)`,
      [a, JSON.stringify({ previousEmailHashPrefix: marketingSuppressionEmailHash(stranger).slice(0, 12) })]);
    const res = await admin(`inquiries/${a}/withdraw-marketing-consent`, { ...marketingBody, expectedEmail: stranger });
    assert.equal(await active(stranger), false, `stranger suppressed (status ${res.status})`);
    assert.equal((await get(b)).marketing_consent, true);
  });
});

const evidence = async (id: number) => ({
  lifecycle: (await events(id)).length,
  inquiry: (await audits(id)).length,
  platform: (await pool.query("SELECT count(*)::int AS n FROM platform_audit_logs WHERE details->>'inquiryId' = $1", [String(id)])).rows[0].n as number,
});

for (const kind of KINDS) {
  test(`FINDING 3: a deliberate repeat ${kind} leaves immutable evidence`, async () => {
    await withApp(async ({ admin }) => {
      const email = `again-${kind}@example.invalid`;
      const a = await seed(email, { company: `again ${kind}` });
      assert.equal((await admin(`inquiries/${a}/${kind}`, bodyFor(kind))).status, 200);
      const before = await evidence(a), first = await suppression(email);
      await new Promise((done) => setTimeout(done, 20));
      assert.equal((await admin(`inquiries/${a}/${kind}`, { ...bodyFor(kind), reason: "Prospect asked a second time" })).status, 200);
      const later = await suppression(email);
      assert.deepEqual(later.suppressed_at, first.suppressed_at, "original evidence preserved");
      assert.ok(later.updated_at > first.updated_at, "older reconsent requests are now invalid");
      const after = await evidence(a);
      assert.ok(after.platform > before.platform && after.lifecycle > before.lifecycle, `no new evidence: ${JSON.stringify({ before, after })}`);
    });
  });
}

test("OBSERVED: a resent request is indistinguishable from a new one and also moves the reconsent cut-off", async () => {
  await withApp(async ({ admin }) => {
    const email = "resent@example.invalid";
    const a = await seed(email, { company: "resent" });
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    await new Promise((done) => setTimeout(done, 20));
    const asked = new Date().toISOString();
    await new Promise((done) => setTimeout(done, 20));
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    assert.equal((await admin(`inquiries/${a}/marketing-reconsent`, reconsentBody(email, { requestedAt: asked }))).status, 409);
  });
});

test("OBSERVED: a privacy request raised before a correction completes on the new address alone", async () => {
  await withApp(async ({ admin }) => {
    const old = "subject-old@example.invalid", next = "subject-new@example.invalid";
    const a = await seed(old, { company: "subject" });
    const created = await admin(`inquiries/${a}/privacy-requests`, { requestType: "marketing_withdrawal", reason: "Prospect asked" });
    const requestId = (await created.json()).privacyRequest.id;
    await correct(admin, a, next);
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    assert.equal((await admin(`inquiries/${a}/privacy-requests/${requestId}`, { status: "completed", reason: "Handled" }, {}, "PATCH")).status, 200);
    assert.equal(await active(old), false);
  });
});

test("OBSERVED: another owner's opt-out follows an inquiry that is corrected away from that address", async () => {
  await withApp(async ({ admin }) => {
    const shared = "carried-owner@example.invalid", right = "carried-a@example.invalid";
    const a = await seed(shared, { company: "A carried" }), b = await seed(shared, { company: "B carried" });
    assert.equal((await admin(`inquiries/${b}/withdraw-marketing-consent`, marketingBody)).status, 200);
    await correct(admin, a, right);
    assert.equal(await active(right), true);
  });
});

test("OBSERVED: the recovery file does not reflect a withdrawal made again after reconsent", async () => {
  await withApp(async ({ admin }) => {
    const email = "recovery@example.invalid";
    const a = await seed(email, { company: "recovery" });
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    const made = await admin("marketing-recovery/manifest", { startNewHistory: true, reason: "Synthetic history" });
    assert.equal(made.status, 200);
    const manifest = await made.json();
    assert.equal((await admin(`inquiries/${a}/marketing-reconsent`, reconsentBody(email))).status, 200);
    // This is also the state a restore to this moment would have after the next withdrawal is lost.
    const restored = await compareManifest(pool, "development", manifest);
    assert.equal(restored.valid && !restored.missing.includes(marketingSuppressionEmailHash(email)), true);
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    const current = await compareManifest(pool, "development", manifest);
    assert.equal(current.valid && !current.missing.includes(marketingSuppressionEmailHash(email)), true);
  });
});
