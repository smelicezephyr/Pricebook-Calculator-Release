/**
 * Phase 6G.12F.6C.1A.7D: what the browser keeps for a withdrawal retry, how the server checks a reused request
 * identifier, and what administrators are told. Synthetic data on a disposable database.
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { registerSalesInquiries, setInquiryEnvironmentForTests } from "./salesInquiries";
import { purgeObsoleteWithdrawalEntries, sendWithdrawal, type WithdrawalIntent } from "../client/src/lib/withdrawalRequestId";
import { withdrawalErrorMessage, withdrawalOutcomeMessage } from "../client/src/lib/withdrawalMessages";
import { PlatformApiError } from "../client/src/lib/platformAdmin";

// ── Browser storage ───────────────────────────────────────────────────────
function storage(initial: Record<string, string> = {}, data = new Map(Object.entries(initial))) {
  return {
    data,
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}
/** The same tab after a refresh: same stored entries, no page memory. */
const reloaded = (s: ReturnType<typeof storage>) => storage({}, s.data);
const fail = (name: string) => () => { throw new DOMException("synthetic", name); };

const intent: WithdrawalIntent = {
  action: "inquiry", environment: "development", actorId: 1, inquiryId: 7,
  reason: "Jane Example jane@example.invalid asked about her health", expectedEmail: "jane@example.invalid",
  verificationMethod: "email_reply_verified", effectiveAt: "2026-01-02T00:00:00.000Z",
};
const lost = () => { throw new TypeError("Failed to fetch"); };
async function attempt(store: any, over: Partial<WithdrawalIntent> = {}, answer: () => unknown = lost, now = 1_000) {
  let id = "";
  await sendWithdrawal({ ...intent, ...over }, async (sent) => { id = sent; return answer(); }, store, now).catch(() => {});
  assert.ok(id, "the request reached the server");
  return id;
}

test("storage holds only internal references, an opaque identifier and a time", async () => {
  const store = storage();
  const id = await attempt(store);
  assert.deepEqual([...store.data], [["pbc-withdrawal:v2:development:1:inquiry:7", JSON.stringify({ id, at: 1_000 })]]);
});

test("earlier entries with typed text and expired entries are removed; unrelated entries stay", () => {
  const store = storage({
    "pbc-withdrawal:marketing:7:Jane asked": '{"id":"old","at":999999999}',
    "pbc-withdrawal:v2:development:1:inquiry:8": '{"id":"expired","at":0}',
    "pbc-withdrawal:v2:development:1:inquiry:9": "not json",
    "pbc-withdrawal:v2:development:1:inquiry:10": '{"id":"live","at":999000}',
    "workspace-context": "keep",
    theme: "keep",
  });
  purgeObsoleteWithdrawalEntries(store, 1_000_000);
  assert.deepEqual([...store.data.keys()], ["pbc-withdrawal:v2:development:1:inquiry:10", "workspace-context", "theme"]);
});

test("the same request keeps its identifier; anything materially different gets its own", async () => {
  const store = storage();
  const first = await attempt(store);
  const variants: Partial<WithdrawalIntent>[] = [
    { verificationMethod: "owner_direct_verification" }, { effectiveAt: "2026-01-03T00:00:00.000Z" }, { effectiveAt: undefined },
    { reason: "Another reason" }, { expectedEmail: "other@example.invalid" }, { actorId: 2 }, { environment: "production" },
    { inquiryId: 8 }, { action: "marketing" },
  ];
  const ids = [first];
  for (const over of variants) ids.push(await attempt(store, over));
  assert.equal(new Set(ids).size, variants.length + 1);
  assert.equal(await attempt(store), first, "an earlier unanswered request is still recognised");
});

test("a refresh restores the identifier; a success retires it; another account never receives it", async () => {
  const store = storage();
  const first = await attempt(store);
  assert.notEqual(await attempt(reloaded(store), { actorId: 2 }), first);
  const after = reloaded(store);
  assert.equal(await attempt(after, {}, () => ({})), first);
  assert.notEqual(await attempt(after), first);
});

test("unavailable, full or uncleanable storage never stops a request and keeps duplicate protection in the page", async () => {
  const good = storage();
  for (const broken of [
    { ...good, getItem: fail("SecurityError") },
    { ...good, setItem: fail("QuotaExceededError") },
    { getItem: fail("SecurityError"), setItem: fail("SecurityError"), removeItem: fail("SecurityError"), length: 1, key: fail("SecurityError") },
  ]) {
    const first = await attempt(broken);
    assert.equal(await attempt(broken), first);
    assert.equal(await attempt(broken, {}, () => ({})), first);
    assert.notEqual(await attempt(broken), first);
  }
  // Removal fails: the settled identifier is not used again.
  const stuck = { ...storage(), removeItem: fail("SecurityError") };
  const first = await attempt(stuck, {}, () => ({}));
  assert.notEqual(await attempt(stuck), first);
});

test("storage that cannot even be opened does not stop a request", async () => {
  const g = globalThis as any;
  const before = g.window;
  g.window = { get sessionStorage(): never { throw new DOMException("synthetic", "SecurityError"); } };
  try {
    let sent = 0;
    await sendWithdrawal(intent, async () => void sent++);
    purgeObsoleteWithdrawalEntries();
    assert.equal(sent, 1);
  } finally {
    g.window = before;
  }
});

test("messages never present an unconfirmed or lapsed withdrawal as active", () => {
  const unknown = /may or may not have been recorded/;
  assert.match(withdrawalErrorMessage(new TypeError("Failed to fetch")), unknown);
  assert.match(withdrawalErrorMessage(new SyntaxError("bad body")), unknown);
  assert.match(withdrawalErrorMessage(new PlatformApiError("could not be confirmed", 500)), unknown);
  assert.match(withdrawalErrorMessage(new PlatformApiError("Sign in again.", 401)), /^This attempt was not recorded/);
  assert.equal(withdrawalErrorMessage(new PlatformApiError("The withdrawal was NOT recorded. Reload.", 409, "refresh_required")), "The withdrawal was NOT recorded. Reload.");
  const replay = withdrawalOutcomeMessage("inquiry", { replayed: true, suppressionActive: false, inquiryWithdrawn: false, previousAddressUnresolved: true, previousAddressInquiryCount: null });
  assert.match(replay, /NOT currently withdrawn/);
  assert.match(replay, /earlier address is NOT suppressed\. Resolve it/);
  assert.doesNotMatch(replay, /0 inquiry/);
  assert.match(withdrawalOutcomeMessage("marketing", { replayed: true }), /NOT currently withdrawn/);
});

// ── Server checks ─────────────────────────────────────────────────────────
async function withApp(run: (post: (path: string, body: object, actor: number) => Promise<{ status: number; body: any }>) => Promise<void>) {
  await initializeBillingFoundation();
  setInquiryEnvironmentForTests("development");
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const id = Number(req.headers["x-test-actor"]);
    req.session = { platformCsrf: "csrf-d" };
    req.auth = Object.assign(() => ({
      tokenType: "session_token", isAuthenticated: true, userId: `user_${id}`, sessionId: "sess_d",
      sessionClaims: { auth_time: Math.floor(Date.now() / 1000), fva: [0, 0] },
    }), { [Symbol.for("@clerk/express.auth")]: true });
    req.isAuthenticated = () => true;
    req.user = { id, name: `admin ${id}`, email: `admin${id}@example.invalid`, platformRole: "super_admin", appStatus: "active", isPlatformOwner: true };
    next();
  });
  registerSalesInquiries(app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await run(async (path, body, actor) => {
      const res = await fetch(`${base}/api/platform-admin/${path}`, {
        method: "POST", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", "x-platform-csrf": "csrf-d", "x-test-actor": String(actor), origin: base },
      });
      return { status: res.status, body: await res.json() };
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    setInquiryEnvironmentForTests(null);
  }
}

const admin = async (tag: string) => (await pool.query(
  "INSERT INTO users (name, email, role) VALUES ($1, $2, 'admin') RETURNING id", [tag, `${tag}@example.invalid`])).rows[0].id as number;
let seq = 0;
async function seed(email: string) {
  const { rows: [row] } = await pool.query(
    `INSERT INTO sales_inquiries (environment, inquiry_type, status, first_name, last_name, business_email, company_name,
       requirements, contact_consent, marketing_consent, dedup_hash)
     VALUES ('development', 'enterprise', 'new', 'Sam', 'Synthetic', $1, 'Synthetic Co', 'Scope', true, true, $2) RETURNING id`,
    [email, `d-${++seq}`]);
  return row.id as number;
}
const evidence = async () => (await pool.query(
  `SELECT (SELECT count(*) FROM platform_audit_logs) AS platform, (SELECT count(*) FROM consent_lifecycle_events) AS lifecycle,
          (SELECT count(*) FROM sales_inquiry_audit) AS inquiry,
          (SELECT string_agg(updated_at::text, ',' ORDER BY id) FROM marketing_consent_suppressions) AS cutoffs`)).rows[0];

for (const path of ["record-inquiry-withdrawal", "withdraw-marketing-consent"] as const) {
  test(`${path}: a reused identifier is replayed only for the same request from the same administrator`, async () => {
    const one = await admin(`one-${path}`), two = await admin(`two-${path}`);
    await withApp(async (post) => {
      const email = `reuse-${path}@example.invalid`;
      const id = await seed(email);
      const inquiry = path === "record-inquiry-withdrawal";
      const body = {
        reason: "Prospect asked", expectedEmail: email, requestId: randomUUID(),
        ...(inquiry ? { verificationMethod: "email_reply_verified", effectiveAt: "2026-01-02T00:00:00.000Z" } : {}),
      };
      const send = (over: object = {}, actor = one) => post(`inquiries/${id}/${path}`, { ...body, ...over }, actor);
      assert.equal((await send()).status, 200);
      const before = await evidence();
      const changes: Array<[object, number]> = [
        [{ reason: "A different reason" }, one], [{ expectedEmail: "someone-else@example.invalid" }, one], [{}, two],
        ...(inquiry ? [
          [{ verificationMethod: "owner_direct_verification" }, one], [{ effectiveAt: "2026-01-03T00:00:00.000Z" }, one],
          [{ effectiveAt: undefined }, one],
        ] as Array<[object, number]> : []),
      ];
      for (const [over, actor] of changes) {
        const res = await send(over, actor);
        assert.deepEqual([res.status, res.body.code], [409, "request_id_reused"], JSON.stringify(over));
        assert.match(res.body.message, /NOT recorded/);
      }
      const same = await send();
      assert.deepEqual([same.status, same.body.replayed, same.body.suppressionActive], [200, true, true]);
      assert.deepEqual(await evidence(), before, "neither refusals nor replays write or move the cut-off");
    });
  });
}

test("after a refresh, a changed request is refused once and then recorded; a delayed replay follows reconsent truthfully", async () => {
  const actor = await admin("refresh");
  await withApp(async (post) => {
    const email = "after-refresh@example.invalid";
    const id = await seed(email);
    const store = storage();
    const run = async (s: any, reason: string, loseResponse = false) => {
      const request: WithdrawalIntent = { action: "marketing", environment: "development", actorId: actor, inquiryId: id, reason, expectedEmail: email };
      let answer: any;
      await sendWithdrawal(request, async (requestId) => {
        answer = await post(`inquiries/${id}/withdraw-marketing-consent`, { reason, expectedEmail: email, requestId }, actor);
        if (loseResponse) lost();
        if (answer.status !== 200) throw new PlatformApiError(answer.body.message, answer.status, answer.body.code);
      }, s).catch(() => {});
      return answer;
    };
    await run(store, "First reason", true);
    const page = reloaded(store);
    assert.equal((await run(page, "Changed reason")).body.code, "request_id_reused");
    assert.equal((await run(page, "Changed reason", true)).body.alreadyWithdrawn, true);
    assert.equal((await post(`inquiries/${id}/marketing-reconsent`, {
      email, requestedAt: new Date().toISOString(), requestChannel: "email_from_address", requestReference: "REQ-0001",
      verificationMethod: "email_reply_verified", disclosureVersion: (await import("./salesInquiries")).PUBLIC_WAITLIST_DISCLOSURE_VERSION,
      scope: "email_marketing", reason: "Prospect asked again", confirmProspectRequested: true,
    }, actor)).status, 200);
    const before = await evidence();
    const delayed = await run(reloaded(store), "Changed reason");
    assert.deepEqual([delayed.body.replayed, delayed.body.suppressionActive], [true, false]);
    assert.match(withdrawalOutcomeMessage("marketing", delayed.body), /NOT currently withdrawn/);
    assert.deepEqual(await evidence(), before);
  });
});

test.after(() => pool.end());
