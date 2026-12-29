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
import { sendWithdrawal } from "../client/src/lib/withdrawalRequestId";
import { randomUUID } from "node:crypto";
import { currentClient, marketingExportBody } from "./consentTestSupport";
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
    fetch(`${base}${url}`, { method, headers: headers(extra), body: JSON.stringify(
      /\/(withdraw-marketing-consent|record-inquiry-withdrawal)$/.test(url) ? currentClient(body as object) : body) });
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

// Phase 6G.12F.6C.1A.7. "FINDING" tests failed before the 1A.7B fix. "APPROVED" tests replace the investigation's
// records of the earlier behaviour with the approved behaviour.

const reviewRows = async (id: number) => (await pool.query(
  `SELECT * FROM prospect_privacy_requests WHERE inquiry_id = $1 AND reason LIKE 'Earlier email address%' ORDER BY id`, [id])).rows;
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

  test(`APPROVED: ${kind} after two corrections reaches only the current address and reviews both earlier ones`, async () => {
    await withApp(async ({ admin }) => {
      const [x, y, z] = ["x", "y", "z"].map((n) => `chain-${n}-${kind}@example.invalid`);
      const a = await seed(x, { company: `chain ${kind}` });
      await correct(admin, a, y);
      await correct(admin, a, z);
      assert.equal((await get(a)).marketing_consent, false, "a correction never grants permission");
      assert.equal((await admin(`inquiries/${a}/${kind}`, { ...bodyFor(kind), expectedEmail: x })).status, 200);
      assert.deepEqual([await active(x), await active(y), await active(z)], [false, false, true]);
      assert.equal((await reviewRows(a)).filter((r) => r.status === "verification_pending").length, 2);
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

// 6G.12F.6C.1A.7C replaces the observation that a resent request without an identifier moved the reconsent cut-off.
test("APPROVED: a request without an identifier is refused before anything changes", async () => {
  await withApp(async ({ admin, base, headers }) => {
    const email = "old-tab@example.invalid";
    const a = await seed(email, { company: "old tab" });
    const made = await admin(`inquiries/${a}/privacy-requests`, { requestType: "marketing_withdrawal", reason: "Prospect asked" });
    assert.equal(made.status, 201);
    const snapshot = async () => [await get(a), await suppression(email) ?? null, await evidence(a),
      (await pool.query("SELECT * FROM prospect_privacy_requests WHERE inquiry_id = $1", [a])).rows];
    // What earlier screens send: a reason, and in the newest of them the address on screen.
    const legacy = (kind: Kind, extra: object = {}) => fetch(`${base}/api/platform-admin/inquiries/${a}/${kind}`,
      { method: "POST", headers: headers(), body: JSON.stringify({ ...bodyFor(kind), ...extra }) });
    const refusedEverywhere = async () => {
      const before = await snapshot();
      for (const kind of KINDS) for (const extra of [{}, { expectedEmail: email }]) {
        const res = await legacy(kind, extra);
        const body = await res.json();
        assert.deepEqual([res.status, body.code], [409, "refresh_required"]);
        assert.match(body.message, /NOT recorded.*Reload the page, then submit the withdrawal again/);
      }
      assert.deepEqual(await snapshot(), before);
    };
    await refusedEverywhere();
    assert.equal((await get(a)).marketing_consent, true);

    // After reloading, the same withdrawal is recorded.
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    assert.equal(await active(email), true);
    // An old tab left open cannot move the cut-off or add events afterwards, so a pending reconsent stays valid.
    await new Promise((done) => setTimeout(done, 20));
    const asked = new Date().toISOString();
    await refusedEverywhere();
    assert.equal((await admin(`inquiries/${a}/marketing-reconsent`, reconsentBody(email, { requestedAt: asked }))).status, 200);
  });
});

test("APPROVED: a privacy request raised before a correction cannot complete while the old address is unresolved", async () => {
  await withApp(async ({ admin }) => {
    const old = "subject-old@example.invalid", next = "subject-new@example.invalid";
    const a = await seed(old, { company: "subject" });
    const created = await admin(`inquiries/${a}/privacy-requests`, { requestType: "marketing_withdrawal", reason: "Prospect asked" });
    const requestId = (await created.json()).privacyRequest.id;
    await correct(admin, a, next);
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    assert.equal((await admin(`inquiries/${a}/privacy-requests/${requestId}`, { status: "completed", reason: "Handled" }, {}, "PATCH")).status, 409);
    assert.equal((await reviewRows(a)).length, 1, "the block leaves a visible review behind");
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

// ── Earlier-address review ────────────────────────────────────────────────

const complete = (admin: Api["admin"], id: number, requestId: number) =>
  admin(`inquiries/${id}/privacy-requests/${requestId}`, { status: "completed", reason: "Handled" }, {}, "PATCH");
const suppressBody = (previousEmail: string, confirmedInquiryCount: number) => ({
  decision: "suppress", previousEmail, evidence: "request_sent_from_address", requestReference: "REQ-0003",
  confirmedInquiryCount, reason: "Verified from that mailbox", confirm: true,
});
const code = async (r: Response) => [r.status, (await r.json()).code];

test("APPROVED: a review stays open through corrections, withdrawals, reopening and status edits", async () => {
  await withApp(async ({ admin, base, headers }) => {
    const adminGet = (p: string) => fetch(`${base}/api/platform-admin/${p}`, { headers: headers() });
    const [x, y, z] = ["x", "y", "z"].map((n) => `sticky-${n}@example.invalid`);
    const a = await seed(x, { company: "sticky" });
    const made = await admin(`inquiries/${a}/privacy-requests`, { requestType: "inquiry_withdrawal", reason: "Prospect asked" });
    const originalRequest = (await made.json()).privacyRequest.id;
    await correct(admin, a, y);
    const res = await admin(`inquiries/${a}/record-inquiry-withdrawal`, { ...withdrawBody, expectedEmail: x });
    const body = await res.json();
    assert.deepEqual([body.previousAddressUnresolved, body.previousAddressInquiryCount, body.suppressionActive], [true, 0, true]);
    const [review] = await reviewRows(a);
    assert.match(review.reason, /did not change the suppression status of the earlier address\. Review separately/);
    const listed = await (await adminGet(`inquiries/${a}`)).json();
    assert.equal(listed.privacyRequests.find((r: any) => r.id === review.id).previous_address_review, "open");

    const patch = (status: string) => admin(`inquiries/${a}/privacy-requests/${review.id}`, { status, reason: "Tidy up" }, {}, "PATCH");
    for (const status of ["completed", "declined"]) assert.deepEqual(await code(await patch(status)), [409, "review_resolution_required"]);
    assert.equal((await patch("received")).status, 200);
    await correct(admin, a, z);
    assert.equal((await admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody)).status, 200);
    assert.equal((await admin(`inquiries/${a}/reopen`, { reason: "Asked to resume", confirmReopen: true })).status, 200);
    assert.deepEqual(await code(await patch("completed")), [409, "review_resolution_required"], "still under review");
    assert.equal((await admin(`inquiries/${a}/record-inquiry-withdrawal`, withdrawBody)).status, 200);
    assert.deepEqual(await code(await complete(admin, a, originalRequest)), [409, "previous_address_unresolved"]);
    // The later correction (y to z) is reviewed too, so each earlier address is resolved on its own.
    assert.equal((await reviewRows(a)).length, 2);
    for (const r of await reviewRows(a)) {
      assert.equal((await admin(`inquiries/${a}/privacy-requests/${r.id}/resolve-previous-address`,
        { decision: "not_requesters", reason: "Mistyped address", confirm: true })).status, 200);
    }
    assert.equal((await complete(admin, a, originalRequest)).status, 200);
    // x was never current during a withdrawal; y and z were.
    assert.deepEqual([await active(x), await active(y), await active(z)], [false, true, true]);
  });
});

test("APPROVED: suppressing an earlier address needs its own verification and shows who is affected", async () => {
  await withApp(async (api) => {
    const { admin, submit } = api;
    const s = await mistypedThenOwnerJoins(api, "resolve");
    assert.equal((await admin(`inquiries/${s.a}/withdraw-marketing-consent`, { ...marketingBody, expectedEmail: s.shared })).status, 200);
    const [review] = await reviewRows(s.a);
    const url = (action: string) => `inquiries/${s.a}/privacy-requests/${review.id}/${action}`;
    const evidenceBefore = await get(s.a);

    assert.deepEqual(await code(await admin(url("previous-address-preview"), { previousEmail: "someone-else@example.invalid" })), [409, "address_mismatch"]);
    assert.deepEqual(await (await admin(url("previous-address-preview"), { previousEmail: s.shared })).json(),
      { matchingInquiryCount: 1, otherInquiryCount: 1, alreadySuppressed: false });
    assert.equal(await active(s.shared), false, "looking changes nothing");
    const resolve = (body: object, extra = {}) => admin(url("resolve-previous-address"), body, extra);
    assert.equal((await resolve({ ...suppressBody(s.shared, 1), evidence: undefined })).status, 400, "no verification");
    assert.equal((await resolve(suppressBody(s.shared, 1), { "x-test-role": "admin2" })).status, 403);
    assert.deepEqual(await code(await resolve(suppressBody("someone-else@example.invalid", 0))), [409, "address_mismatch"]);
    assert.deepEqual(await code(await resolve(suppressBody(s.shared, 0))), [409, "affected_count_changed"]);
    assert.equal(await active(s.shared), false);

    assert.equal((await resolve(suppressBody(s.shared, 1))).status, 200);
    assert.equal(await active(s.shared), true);
    assert.equal((await get(s.b.id)).marketing_consent, false, "the whole mailbox is opted out once verified");
    const after = await get(s.a);
    for (const column of ["marketing_consent", "original_marketing_consent", "consent_recorded_at", "disclosure_version"]) {
      assert.deepEqual(after[column], evidenceBefore[column], column);
    }
    assert.deepEqual(await code(await resolve(suppressBody(s.shared, 1))), [409, "review_closed"]);
    assert.deepEqual(await code(await admin(`inquiries/${s.a}/privacy-requests/${review.id}`, { status: "received", reason: "Reopen it" }, {}, "PATCH")), [409, "review_closed"]);
    assert.ok((await submit(s.shared, "C resolve")).ok);
    assert.equal((await byEmail(s.shared, "C resolve")).marketing_consent, false);

    // The review itself stores no address and no new email hash.
    const stored = JSON.stringify([await reviewRows(s.a), (await pool.query(
      `SELECT details FROM platform_audit_logs WHERE action LIKE 'prospect.previous_address_review%' AND details->>'inquiryId' = $1`, [String(s.a)])).rows]);
    assert.doesNotMatch(stored, /@|[0-9a-f]{12}/);
  });
});

test("APPROVED: declining an earlier address leaves its owner's consent alone and grants none", async () => {
  await withApp(async (api) => {
    const s = await mistypedThenOwnerJoins(api, "decline");
    const sent = { ...marketingBody, expectedEmail: s.shared, requestId: randomUUID() };
    for (const replayed of [false, true]) {
      const body = await (await api.admin(`inquiries/${s.a}/withdraw-marketing-consent`, sent)).json();
      assert.deepEqual([body.replayed, body.previousAddressUnresolved], [replayed, true]);
    }
    assert.equal((await reviewRows(s.a)).length, 1);
    const [review] = await reviewRows(s.a);
    assert.equal((await api.admin(`inquiries/${s.a}/privacy-requests/${review.id}/resolve-previous-address`,
      { decision: "not_requesters", reason: "Mistyped address", confirm: true })).status, 200);
    assert.equal((await get(s.b.id)).marketing_consent, true);
    assert.equal((await get(s.a)).marketing_consent, false);
    assert.equal(await active(s.shared), false);
    assert.equal((await reviewRows(s.a))[0].status, "declined");
  });
});

// ── Repeat withdrawals and duplicate requests ─────────────────────────────

for (const kind of KINDS) {
  test(`APPROVED: copies of one ${kind} are processed once; a new one is recorded`, async () => {
    await withApp(async ({ admin }) => {
      const email = `dedupe-${kind}@example.invalid`;
      const a = await seed(email, { company: `dedupe ${kind}` });
      const send = (requestId: string, reason = "Prospect asked", id = a, path: string = kind) =>
        admin(`inquiries/${id}/${path}`, { ...bodyFor(path as Kind), reason, requestId });
      assert.equal((await send(randomUUID())).status, 200);
      const first = await suppression(email), before = await evidence(a);

      const repeat = randomUUID();
      const copies = await Promise.all(Array.from({ length: 6 }, () => send(repeat, "Asked a second time")));
      assert.deepEqual(copies.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
      assert.equal((await Promise.all(copies.map((r) => r.json()))).filter((b) => b.replayed).length, 5);
      assert.deepEqual(await evidence(a), { lifecycle: before.lifecycle + 1, inquiry: before.inquiry + 1, platform: before.platform + 1 });
      const second = await suppression(email);
      assert.deepEqual(second.suppressed_at, first.suppressed_at);
      assert.ok(second.updated_at > first.updated_at);

      const event = (await pool.query("SELECT * FROM consent_lifecycle_events WHERE inquiry_id = $1 ORDER BY id DESC LIMIT 1", [a])).rows[0];
      assert.deepEqual([event.event_type, event.environment, event.actor_name, event.reason], ["marketing_withdrawn", "development", "owner", "Asked a second time"]);
      assert.ok(event.created_at);
      assert.deepEqual([event.details.repeat, event.details.suppressionActive], [true, true]);
      assert.equal(new Date(event.details.originalSuppressedAt).getTime(), first.suppressed_at.getTime());
      assert.ok(event.details.reconsentCutoff);
      await assert.rejects(pool.query("UPDATE consent_lifecycle_events SET reason = 'x' WHERE id = $1", [event.id]), /immutable/);

      // A late retry after a reconsent writes nothing and does not withdraw again.
      if (kind === "record-inquiry-withdrawal") {
        assert.equal((await admin(`inquiries/${a}/reopen`, { reason: "Asked to resume", confirmReopen: true })).status, 200);
      }
      assert.equal((await admin(`inquiries/${a}/marketing-reconsent`, reconsentBody(email))).status, 200);
      const settled = [await evidence(a), await suppression(email), await get(a)];
      const late = await (await send(repeat, "Asked a second time")).json();
      assert.deepEqual([late.replayed, late.suppressionActive], [true, false], "the reply says consent is not currently withdrawn");
      assert.deepEqual([await evidence(a), await suppression(email), await get(a)], settled);

      const other = await seed(`dedupe-other-${kind}@example.invalid`, { company: `other ${kind}` });
      assert.deepEqual(await code(await send(repeat, "Other record", other)), [409, "request_id_reused"]);
      assert.deepEqual(await code(await send(repeat, "Other action", a, KINDS.find((k) => k !== kind)!)), [409, "request_id_reused"]);
      assert.equal((await get(other)).marketing_consent, true);

      assert.equal((await send(randomUUID(), "A new request")).status, 200);
      assert.equal(await active(email), true);
    });
  });
}

test("APPROVED: the screen reuses a request id until it gets a definite answer, including after a refresh", async () => {
  const saved = new Map<string, string>();
  const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) };
  const ids: string[] = [];
  const attempt = (status?: number, reason = "Prospect asked", now = 1_000) =>
    sendWithdrawal({ action: "marketing", environment: "development", actorId: 1, inquiryId: 7, reason }, async (id) => {
      ids.push(id);
      if (status !== 200) throw Object.assign(new Error("failed"), status ? { status } : {});
    }, store, now).catch(() => {});
  await attempt();          // no response
  await attempt(503);       // a page refresh keeps the same storage
  await attempt(403);
  await attempt(200);
  assert.equal(new Set(ids).size, 1);
  await attempt(200);       // a new deliberate withdrawal
  assert.equal(new Set(ids).size, 2);
  await attempt(409);
  await attempt(500);
  assert.equal(new Set(ids).size, 4);
  await attempt(500, "A different request");
  await attempt(200, "Prospect asked", 1_000 + 16 * 60 * 1000);
  assert.equal(new Set(ids).size, 6);
});

// ── Recovery files ────────────────────────────────────────────────────────

test("APPROVED: recovery files tell withdrawal, reconsent and a newer withdrawal apart, or stay blocked", async () => {
  await withApp(async ({ base, headers, admin }) => {
    const email = "recovery@example.invalid", hash = marketingSuppressionEmailHash(email);
    const a = await seed(email, { company: "recovery" });
    await seed("recovery-other@example.invalid", { company: "recovery other" });
    const file = async (body: object) => (await admin("marketing-recovery/manifest", body)).json();
    const exportWith = async (manifest: object) => {
      const res = await fetch(`${base}/api/platform-admin/inquiries/export`, { method: "POST", headers: headers(),
        body: JSON.stringify({ exportProfile: "marketing", recoveryManifest: manifest, confirmNewestRecoveryFile: true }) });
      return res.status === 200 ? "exported" : (await res.json()).code;
    };
    const withdraw = () => admin(`inquiries/${a}/withdraw-marketing-consent`, marketingBody);
    const pause = () => new Promise((done) => setTimeout(done, 5));

    // 1. The original withdrawal is on the file.
    await withdraw();
    await pause();
    const original = await file({ startNewHistory: true, reason: "Synthetic history" });
    assert.ok(original.entries.includes(hash));
    assert.equal(await exportWith(original), "exported");

    // 2. Verified reconsent. The old file cannot show this is still the latest state. This is also exactly what a
    //    database restored to before a later withdrawal looks like.
    assert.equal((await admin(`inquiries/${a}/marketing-reconsent`, reconsentBody(email))).status, 200);
    assert.equal(await exportWith(original), "recovery_lift_unconfirmed");
    for (const confirmLiftedEntries of [undefined, 2]) {
      const refused = await file({ previousManifest: original, confirmLiftedEntries });
      assert.deepEqual([refused.code, refused.liftedCount], ["recovery_lift_confirmation_required", 1]);
    }

    // 3. A newer withdrawal: neither file made before it is accepted.
    const afterReconsent = await file({ previousManifest: original, confirmLiftedEntries: 1 });
    assert.equal(afterReconsent.entries.includes(hash), false);
    assert.equal(await exportWith(afterReconsent), "exported");
    await pause();
    await withdraw();
    assert.equal(await exportWith(original), "recovery_manifest_outdated");
    assert.equal(await exportWith(afterReconsent), "recovery_manifest_outdated");

    // 4. An owner who lost the newer withdrawal in a restore, and holds the old file, can put it back.
    const latest = await file({ previousManifest: afterReconsent });
    assert.equal(await exportWith(latest), "exported");
    assert.equal((await admin(`inquiries/${a}/marketing-reconsent`, reconsentBody(email))).status, 200);
    assert.equal(await exportWith(latest), "recovery_lift_unconfirmed");
    const reconciled = await admin("marketing-recovery/reconcile",
      { manifest: latest, reason: "Cannot confirm the lift", confirmReconciliation: true, resuppressLifted: true });
    assert.deepEqual(await reconciled.json(), { approved: true, restored: 1 });
    assert.equal(await active(email), true);
    assert.equal((await get(a)).marketing_consent, false);
    assert.equal(await exportWith(latest), "exported");

    // A repeat withdrawal of a listed address also dates the file.
    await pause();
    await withdraw();
    assert.equal(await exportWith(latest), "recovery_manifest_outdated");
  });
});

// The known limit, recorded so nobody mistakes the checks above for complete protection.
test("LIMIT: a withdrawal made after the newest file and then lost cannot be detected without outside storage", async () => {
  await withApp(async ({ admin }) => {
    const a = await seed("limit@example.invalid", { company: "limit" });
    const made = await admin("marketing-recovery/manifest", { startNewHistory: true, reason: "Synthetic history" });
    const manifest = await made.json();
    // Restoring a snapshot from before the next withdrawal gives exactly this present state.
    const restored = await compareManifest(pool, "development", manifest);
    assert.equal(restored.valid && !restored.missing.length && !restored.lifted.length && !restored.withdrawnSince, true);
    assert.ok(a);
  });
});
