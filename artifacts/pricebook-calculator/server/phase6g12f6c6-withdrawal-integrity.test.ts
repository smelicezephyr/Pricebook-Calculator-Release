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
import { getConsentLifecycleReady } from "./consentLifecycle";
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
const openReviews = async (id: number) =>
  (await pool.query(`SELECT id FROM prospect_privacy_requests WHERE inquiry_id = $1 AND status = 'verification_pending'`, [id])).rows;
const active = async (email: string) => { const s = await suppression(email); return Boolean(s) && s.reconsented_at === null; };

/**
 * The current address ends withdrawn whichever of the three is served first.
 * Changed by 6G.12F.6C.1A.7B: the earlier address is no longer suppressed automatically, so it stays suppressed only
 * if it was withdrawn while it was current. `previous` states which; null means either order was possible.
 */
async function assertWithdrawn(kind: Kind, id: number, email: string, next: string, bystander: any, label: string, previous: boolean | null) {
  const row = await get(id);
  assert.equal(row.business_email, next, `${label}: correction applied`);
  assert.equal(row.marketing_consent, false, `${label}: consent`);
  assert.equal(row.original_marketing_consent, true, `${label}: original consent`);
  assert.equal(row.disclosure_version, "synthetic-v0", `${label}: original evidence`);
  assert.equal(Boolean(row.inquiry_withdrawn_at), kind === "record-inquiry-withdrawal", `${label}: inquiry state`);
  if (previous !== null) assert.equal(await active(email), previous, `${label}: previous address`);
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

for (const kind of KINDS) {
  for (const order of ORDERS) {
    test(`${kind}: served in the order ${order.join(", ")}`, async () => {
      await withApp(async ({ admin }) => {
        const bystander = await get(await seed(`bystander-${++seq}@example.invalid`, { company: "Unrelated" }));
        const s = await prepare(admin, `order-${kind}-${order.join("-")}`);
        const results = await inOrder(s.id, order.map((name) => s.requests(kind)[name]));
        const by = Object.fromEntries(order.map((name, i) => [name, results[i]]));
        assert.equal(by.correct.status, 200, JSON.stringify(by.correct.body));
        assert.equal(by.withdraw.status, 200, `withdrawal answered ${by.withdraw.status} ${JSON.stringify(by.withdraw.body)}`);
        const reconsentFirst = order[0] === "reconsent";
        assert.equal(by.reconsent.status, reconsentFirst ? 200 : 409, JSON.stringify(by.reconsent.body));
        // Reconsent, then correction, then withdrawal: the earlier address is left for review, not suppressed.
        const leftForReview = order.join() === "reconsent,correct,withdraw";
        await assertWithdrawn(kind, s.id, s.email, s.next, bystander, order.join(","), !leftForReview);
        if (leftForReview) {
          assert.equal(by.withdraw.body.previousAddressUnresolved, true);
          assert.equal((await openReviews(s.id)).length, 1);
        }
      });
    });
  }
}

test("a repeated withdrawal is newer than any reconsent request made before it", async () => {
  await withApp(async ({ admin }) => {
    for (const kind of KINDS) {
      const email = `repeat-${kind}@example.invalid`;
      const id = await seed(email, { company: kind });
      assert.equal((await admin(`inquiries/${id}/withdraw-marketing-consent`, marketingBody)).status, 200);
      await new Promise((done) => setTimeout(done, 20));
      const asked = new Date().toISOString();
      await new Promise((done) => setTimeout(done, 20));
      assert.equal((await admin(`inquiries/${id}/${kind}`, kind === "record-inquiry-withdrawal" ? withdrawBody : marketingBody)).status, 200);
      if (kind === "record-inquiry-withdrawal") {
        assert.equal((await admin(`inquiries/${id}/reopen`, { reason: "Asked to resume", confirmReopen: true })).status, 200);
      }
      const stale = await admin(`inquiries/${id}/marketing-reconsent`, reconsentBody(email, { requestedAt: asked }));
      assert.equal(stale.status, 409, `${kind}: an older request lifted a newer withdrawal`);
      assert.equal(await active(email), true);
      assert.equal((await get(id)).marketing_consent, false);
      // A request made after the latest withdrawal still works.
      assert.equal((await admin(`inquiries/${id}/marketing-reconsent`, reconsentBody(email))).status, 200);
      assert.equal((await get(id)).marketing_consent, true);
      assert.equal(await active(email), false);
    }
  });
});

// Changed by 6G.12F.6C.1A.7B: previously asserted that both addresses were suppressed.
test("a withdrawal from a screen still showing the old address withdraws the current one and opens a review", async () => {
  await withApp(async ({ admin, submit }) => {
    for (const kind of KINDS) {
      const bystander = await get(await seed(`bystander-${kind}@example.invalid`, { company: "Unrelated" }));
      const s = await prepare(admin, `screen-${kind}`);
      // Consent was given again, then the address was corrected: the old address is marketable when the click arrives.
      assert.equal((await s.requests(kind).reconsent()).status, 200);
      assert.equal((await s.requests(kind).correct()).status, 200);
      assert.equal(await active(s.email), false);
      const body = kind === "record-inquiry-withdrawal" ? withdrawBody : marketingBody;

      // An address this inquiry never had is refused, says so, and changes nothing.
      const before = [await get(s.id), await events(s.id), await audits(s.id), await suppression(s.email), await suppression(bystander.business_email)];
      const refused = await admin(`inquiries/${s.id}/${kind}`, { ...body, expectedEmail: bystander.business_email });
      const refusal = await refused.json();
      assert.deepEqual([refused.status, refusal.code], [409, "stale_prospect_state"]);
      assert.match(refusal.message, /NOT recorded/);
      assert.deepEqual([await get(s.id), await events(s.id), await audits(s.id), await suppression(s.email), await suppression(bystander.business_email)], before);

      const done = await admin(`inquiries/${s.id}/${kind}`, { ...body, expectedEmail: s.email.toUpperCase() });
      assert.equal(done.status, 200);
      assert.equal((await done.json()).previousAddressUnresolved, true);
      await assertWithdrawn(kind, s.id, s.email, s.next, bystander, kind, false);
      assert.equal((await openReviews(s.id)).length, 1);

      // The current address cannot come back through a new public submission.
      for (const address of [s.next]) {
        assert.ok((await submit(address, `Again ${kind}`)).ok);
        const { rows } = await pool.query("SELECT marketing_consent FROM sales_inquiries WHERE lower(business_email) = $1", [address]);
        assert.ok(rows.length > 0 && rows.every((r) => r.marketing_consent === false), address);
      }
      // Changed: a deliberate repeat is now audited once. It adds no second inquiry withdrawal or review.
      const before2 = (await events(s.id)).length;
      assert.equal((await admin(`inquiries/${s.id}/${kind}`, { ...body, expectedEmail: s.email })).status, 200);
      assert.equal((await events(s.id)).length, before2 + 1);
      assert.equal((await events(s.id)).filter((e) => e.event_type === "inquiry_withdrawn").length, kind === "record-inquiry-withdrawal" ? 1 : 0);
      assert.equal((await openReviews(s.id)).length, 1);
    }
  });
});

test("privacy requests are completed only once the withdrawal is really recorded", async () => {
  await withApp(async ({ admin }) => {
    for (const [kind, requestType] of [["record-inquiry-withdrawal", "inquiry_withdrawal"], ["withdraw-marketing-consent", "marketing_withdrawal"]] as const) {
      const email = `request-${requestType}@example.invalid`, next = `request-new-${requestType}@example.invalid`;
      const id = await seed(email, { company: requestType });
      const created = await admin(`inquiries/${id}/privacy-requests`, { requestType, reason: "Prospect asked" });
      assert.equal(created.status, 201);
      const requestId = (await created.json()).privacyRequest.id;
      const complete = () => admin(`inquiries/${id}/privacy-requests/${requestId}`, { status: "completed", reason: "Handled" }, {}, "PATCH");
      assert.equal((await admin(`inquiries/${id}/correct-email`, correctionBody(next))).status, 200);
      assert.equal((await complete()).status, 409, "a correction alone fulfils nothing");
      assert.equal((await admin(`inquiries/${id}/${kind}`, { ...(kind === "record-inquiry-withdrawal" ? withdrawBody : marketingBody), expectedEmail: email })).status, 200);
      // Changed by 6G.12F.6C.1A.7B: completion now waits for the earlier address to be resolved.
      assert.equal(await active(email), false);
      const blocked = await complete();
      assert.deepEqual([blocked.status, (await blocked.json()).code], [409, "previous_address_unresolved"]);
      const [review] = await openReviews(id);
      assert.equal((await admin(`inquiries/${id}/privacy-requests/${review.id}/resolve-previous-address`, {
        decision: "suppress", previousEmail: email, evidence: "request_sent_from_address", requestReference: "REQ-0002",
        confirmedInquiryCount: 0, reason: "Verified from that mailbox", confirm: true,
      })).status, 200);
      assert.equal((await complete()).status, 200);
      assert.equal(await active(email) && await active(next), true);
    }
  });
});

test("120 rounds of simultaneous withdrawal, correction and reconsent always end withdrawn", async () => {
  await withApp(async ({ admin }) => {
    const bystander = await get(await seed("bystander-stress@example.invalid", { company: "Unrelated" }));
    const served: Record<string, number> = {};
    for (let n = 0; n < 120; n++) {
      const kind = KINDS[n % 2];
      const s = await prepare(admin, `stress-${n}`);
      // Rotate which request is sent first, so each gets the chance to be served first.
      const names = ORDERS[n % ORDERS.length];
      const results = await Promise.all(names.map((name) => s.requests(kind)[name]()));
      const by = Object.fromEntries(names.map((name, i) => [name, results[i].status]));
      assert.equal(by.withdraw, 200, `round ${n}: withdrawal answered ${by.withdraw}`);
      assert.equal(by.correct, 200, `round ${n}: correction answered ${by.correct}`);
      assert.ok([200, 409].includes(by.reconsent), `round ${n}: reconsent answered ${by.reconsent}`);
      served[`reconsent ${by.reconsent}`] = (served[`reconsent ${by.reconsent}`] ?? 0) + 1;
      // The earlier address may stay open only when a reconsent had lifted it before the correction.
      await assertWithdrawn(kind, s.id, s.email, s.next, bystander, `round ${n}`, by.reconsent === 409 ? true : null);
    }
    const { rows: [idle] } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
    assert.equal(idle.n, 0);
  });
});

test("two inquiries sharing an address, corrections and public submissions together cause no deadlock or lost withdrawal", async () => {
  await withApp(async ({ admin, submit }) => {
    for (let n = 0; n < 20; n++) {
      await resetInquiryRateLimitsForTests();
      const email = `shared-${n}@example.invalid`, nextA = `shared-a-${n}@example.invalid`, nextB = `shared-b-${n}@example.invalid`;
      const a = await seed(email, { company: `A ${n}` }), b = await seed(email, { company: `B ${n}` });
      const results = await Promise.all([
        admin(`inquiries/${a}/correct-email`, correctionBody(nextA)),
        admin(`inquiries/${b}/record-inquiry-withdrawal`, { ...withdrawBody, expectedEmail: email }),
        admin(`inquiries/${b}/correct-email`, correctionBody(nextB)),
        admin(`inquiries/${a}/withdraw-marketing-consent`, { ...marketingBody, expectedEmail: email }),
        submit(email, `New ${n}`),
      ]);
      assert.deepEqual(results.slice(0, 4).map((r) => r.status), [200, 200, 200, 200], `round ${n}`);
      assert.ok(results[4].status < 500, `round ${n}: submission answered ${results[4].status}`);
      // Changed by 6G.12F.6C.1A.7B: the original shared address is suppressed only if a withdrawal was served while it
      // was still current, so only the corrected addresses have a fixed outcome.
      for (const address of [nextA, nextB]) assert.equal(await active(address), true, `round ${n}: ${address}`);
      assert.ok((await get(b)).inquiry_withdrawn_at);
      const { rows } = await pool.query("SELECT 1 FROM sales_inquiries WHERE business_email = ANY($1) AND marketing_consent", [[nextA, nextB]]);
      assert.equal(rows.length, 0, `round ${n}`);
    }
  });
});
