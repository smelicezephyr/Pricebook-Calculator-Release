/**
 * Interactive tests: the real Sales & Waitlist panel, rendered in a DOM, driving the real admin routes
 * against a disposable database.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { createServer, request as httpRequest } from "node:http";
import express from "express";
import esbuild from "esbuild";
import { JSDOM } from "jsdom";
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

// ---------------------------------------------------------------------------------------------- DOM
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://panel.test/", pretendToBeVisual: true });
const win = dom.window as any;
const g = globalThis as any;
// Every DOM global the components or their libraries may reach for, without replacing what Node already provides.
for (const key of Object.getOwnPropertyNames(win)) {
  if (!(key in g)) Object.defineProperty(g, key, { configurable: true, get: () => win[key] });
}
for (const key of ["window", "document", "navigator", "Event", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  const value = key === "window" ? win : typeof win[key] === "function" && /^[a-z]/.test(key) ? win[key].bind(win) : win[key];
  Object.defineProperty(g, key, { configurable: true, writable: true, value });
}
g.ResizeObserver = win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
win.HTMLElement.prototype.scrollIntoView = () => {};
win.HTMLElement.prototype.hasPointerCapture = () => false;
win.HTMLElement.prototype.releasePointerCapture = () => {};
g.IS_REACT_ACT_ENVIRONMENT = false;

async function loadPanel() {
  const clientSrc = path.resolve(process.cwd(), "client/src");
  const built = await esbuild.build({
    stdin: {
      contents: `
        import React from "react";
        import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
        import Panel from "./components/platform/SalesPartnershipsPanel";
        export * from "@testing-library/react";
        const clients = [];
        export function dispose() { for (const c of clients.splice(0)) c.clear(); }
        export function element() {
          const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
          clients.push(client);
          return React.createElement(QueryClientProvider, { client }, React.createElement(Panel));
        }`,
      resolveDir: clientSrc,
      loader: "tsx",
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    // Everything is bundled: the project tsconfig points "react" at its type declarations, which must not apply here.
    tsconfigRaw: {},
    alias: { "@": clientSrc, "@shared": path.resolve(process.cwd(), "shared") },
  });
  const mod = { exports: {} as any };
  new Function("require", "module", "exports", built.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports as { element: () => any; [k: string]: any };
}

// ---------------------------------------------------------------------------------------------- server
const SECRET = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

interface Sent { method: string; url: string; body: any; status?: number }
interface Ctx {
  screen: any; fire: any; waitFor: any; log: Sent[];
  call: (url: string, o?: { method?: string; body?: unknown; role?: string | null; csrf?: boolean }) => Promise<{ status: number; body: any; text: string }>;
  /** Holds matching responses until released. */
  hold: (match: (method: string, url: string) => boolean) => { release: () => void; arrived: () => number };
  confirms: string[]; answer: { discard: boolean };
}

async function withPanel(run: (ctx: Ctx) => Promise<void>, role = "owner", show = true) {
  await initializeBillingFoundation();
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({ NODE_ENV: "development", PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent", PUBLIC_INQUIRY_RATE_LIMIT_SECRET: SECRET });
  await resetInquiryRateLimitsForTests();
  await pool.query("UPDATE public_inquiry_channels SET is_open = TRUE");

  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const as = req.headers["x-test-role"];
    req.session = { platformCsrf: "csrf-i" };
    req.auth = Object.assign(() => ({
      tokenType: "session_token", isAuthenticated: Boolean(as), userId: as ? `user_${as}` : null,
      sessionId: "sess_i", sessionClaims: { auth_time: Math.floor(Date.now() / 1000), fva: [0, 0] },
    }), { [Symbol.for("@clerk/express.auth")]: true });
    req.isAuthenticated = () => Boolean(as);
    req.user = as
      ? { id: null, name: as, email: `${as}@example.invalid`, platformRole: as === "member" ? "user" : "super_admin", appStatus: "active", isPlatformOwner: as === "owner" }
      : undefined;
    next();
  });
  registerSalesInquiries(app);
  await registerRoutes(createServer(app), app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  const call: Ctx["call"] = (url, o = {}) => new Promise((resolve, reject) => {
    const payload = o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    const req = httpRequest(`${base}${url}`, {
      method: o.method ?? "GET",
      headers: {
        origin: base,
        ...(o.role === null ? {} : { "x-test-role": o.role ?? role }),
        ...(o.csrf === false ? {} : { "x-platform-csrf": "csrf-i" }),
        ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
      },
    }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let body: any = null;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, body, text });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });

  const log: Sent[] = [];
  const holds: Array<{ match: (m: string, u: string) => boolean; gate: Promise<void>; arrived: number }> = [];
  const hold: Ctx["hold"] = (match) => {
    let release!: () => void;
    const entry = { match, gate: new Promise<void>((r) => (release = r)), arrived: 0 };
    holds.push(entry);
    return { release: () => { holds.splice(holds.indexOf(entry), 1); release(); }, arrived: () => entry.arrived };
  };
  const realFetch = g.fetch;
  g.fetch = async (url: string, init: any = {}) => {
    const method = init.method ?? "GET";
    if (url === "/api/platform-admin/csrf") return new Response(JSON.stringify({ token: "csrf-i" }), { headers: { "content-type": "application/json" } });
    const sent: Sent = { method, url, body: init.body ? JSON.parse(init.body) : undefined };
    log.push(sent);
    const res = await call(url, { method, body: init.body });
    sent.status = res.status;
    for (const h of holds) if (h.match(method, url)) { h.arrived++; await h.gate; }
    return new Response(res.text, { status: res.status, headers: { "content-type": "application/json" } });
  };
  const confirms: string[] = [];
  const answer = { discard: true };
  win.confirm = (message: string) => { confirms.push(message); return answer.discard; };

  const { element, dispose, render, cleanup, screen, fireEvent, waitFor } = await loadPanel();
  try {
    if (show) render(element());
    await run({
      screen, fire: fireEvent, log, call, hold, confirms, answer,
      waitFor: (fn: () => unknown) => waitFor(fn, { timeout: 8000 }),
    });
  } finally {
    cleanup();
    dispose();
    holds.length = 0;
    g.fetch = realFetch;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
}

// ---------------------------------------------------------------------------------------------- data
async function reset() {
  await pool.query("DELETE FROM promotional_enrollments");
  await pool.query("DELETE FROM sales_inquiry_audit");
  await pool.query("DELETE FROM inquiry_test_record_submissions");
  await pool.query("DELETE FROM prospect_privacy_requests");
  await pool.query("DELETE FROM sales_inquiries");
}

let seeded = 0;
async function seed(company: string, o: { email?: string; status?: string; notes?: string; type?: string; test?: boolean; daysAgo?: number } = {}) {
  const n = ++seeded;
  const { rows: [row] } = await pool.query(
    `INSERT INTO sales_inquiries (environment, inquiry_type, status, first_name, last_name, business_email, company_name,
        requirements, internal_notes, dedup_hash, contact_consent, marketing_consent, created_at)
     VALUES ('development', $1, $2, 'Sam', 'Synthetic', $3, $4, 'Synthetic', $5, $6, TRUE, TRUE, now() - ($7::int * interval '1 day'))
     RETURNING id`,
    [o.type ?? "enterprise", o.status ?? "new", o.email ?? `seed-${n}@example.invalid`, company, o.notes ?? null, `seed-${n}`, o.daysAgo ?? 0]);
  if (o.test) {
    await pool.query(`UPDATE sales_inquiries SET is_test_record = TRUE, test_classified_at = now(), test_classification_reason = 'Synthetic test' WHERE id = $1`, [row.id]);
  }
  return row.id as number;
}
const held = async (inquiryId: number, requirements: string) => (await pool.query(
  `INSERT INTO inquiry_test_record_submissions (environment, inquiry_id, submission) VALUES ('development', $1, $2) RETURNING id`,
  [inquiryId, { requirements, businessEmail: "held@example.invalid" }])).rows[0].id as number;
const record = async (id: number) => (await pool.query("SELECT * FROM sales_inquiries WHERE id = $1", [id])).rows[0];

const scoping = (screen: any) => screen.getByPlaceholderText("Scoping notes...") as HTMLTextAreaElement;
const openRow = async (c: Ctx, id: number, company: string) => {
  c.fire.click(await c.screen.findByTestId(`inquiry-row-${id}`));
  await c.waitFor(() => assert.equal(c.screen.getByTestId("prospect-detail-panel").querySelector("h3")?.textContent, company));
};
const openHeld = async (c: Ctx, id: number) => {
  const banner = await c.screen.findByTestId("held-submission-banner");
  c.fire.click(banner.querySelector(`[data-testid="open-held-${id}"]`) ?? banner.querySelector("button"));
};

// ---------------------------------------------------------------------------------------------- helpers
const panel = (c: Ctx) => c.screen.getByTestId("prospect-detail-panel") as HTMLElement;
const heading = (c: Ctx) => panel(c).querySelector("h3")?.textContent;
const shows = (c: Ctx, company: string) => c.waitFor(() => assert.equal(heading(c), company));
const type = (c: Ctx, element: any, value: string) => c.fire.change(element, { target: { value } });
const field = (c: Ctx, testId: string) => c.screen.getByTestId(testId) as HTMLInputElement;
// Booleans only: node:assert would try to print a whole DOM node on failure, which takes minutes.
const missing = (c: Ctx, testId: string) => assert.ok(!c.screen.queryByTestId(testId), testId);
const save = (c: Ctx) => c.screen.getByText("Save Audited Update").closest("button") as HTMLButtonElement;
const statusShown = (c: Ctx) => panel(c).querySelector('[role="combobox"]')?.textContent;
const writes = (c: Ctx) => c.log.filter((s) => s.method !== "GET");
const settle = () => new Promise((r) => setTimeout(r, 250));
const it = (name: string, run: () => Promise<void>) => test(name, { timeout: 90_000 }, async () => { await reset(); await run(); });

async function pair() {
  const alpha = await seed("Alpha Co", { notes: "Alpha saved", status: "qualified" });
  const bravo = await seed("Bravo Co", { notes: "Bravo saved notes", status: "contacted" });
  await held(bravo, "Bravo repeat");
  return { alpha, bravo };
}

// ---------------------------------------------------------------------------------------------- tests
// The original reproduction, unchanged: it failed at 2d64a5e with Alpha's draft shown and saved on Bravo.
test("REPRO: opening a record from the held-submission alert never carries drafts to it", { timeout: 60000 }, async () => {
  await reset();
  const alpha = await seed("Alpha Co", { notes: "Alpha saved" });
  const bravo = await seed("Bravo Co", { status: "contacted", notes: "Bravo saved notes" });
  await held(bravo, "Bravo repeat");
  await withPanel(async (c) => {
    await openRow(c, alpha, "Alpha Co");
    c.fire.change(scoping(c.screen), { target: { value: "PRIVATE ALPHA DRAFT" } });
    await openHeld(c, bravo);
    await c.waitFor(() => assert.equal(c.screen.getByTestId("prospect-detail-panel").querySelector("h3")?.textContent, "Bravo Co"));
    assert.equal(scoping(c.screen).value, "Bravo saved notes");
    c.fire.click(c.screen.getByText("Save Audited Update"));
    await c.waitFor(() => assert.ok(c.log.some((s) => s.method === "PATCH" && s.status)));
    const saved = await record(bravo);
    assert.deepEqual([saved.status, saved.internal_notes], ["contacted", "Bravo saved notes"]);
  });
});

it("opening a record from the held-submission alert asks first and never carries drafts to it", async () => {
  const { alpha, bravo } = await pair();
  await withPanel(async (c) => {
    await openRow(c, alpha, "Alpha Co");
    assert.equal(statusShown(c), "Qualified");
    type(c, scoping(c.screen), "PRIVATE ALPHA DRAFT");

    const unload = new win.Event("beforeunload", { cancelable: true });
    win.dispatchEvent(unload);
    assert.equal(unload.defaultPrevented, true, "closing the tab warns while a draft is unsaved");

    // A list reload for a new search must not discard the open record.
    type(c, c.screen.getByPlaceholderText(/search/i), "nothing-matches-this");
    await c.waitFor(() => assert.ok(!c.screen.queryByTestId(`inquiry-row-${alpha}`)));
    assert.equal(heading(c), "Alpha Co");
    assert.equal(scoping(c.screen).value, "PRIVATE ALPHA DRAFT");

    c.answer.discard = false;
    await openHeld(c, bravo);
    assert.match(c.confirms.at(-1)!, /Discard unsaved changes for #\d+ Alpha Co\?/);
    assert.equal(heading(c), "Alpha Co");
    assert.equal(scoping(c.screen).value, "PRIVATE ALPHA DRAFT");

    c.answer.discard = true;
    await openHeld(c, bravo);
    await shows(c, "Bravo Co");
    assert.equal(scoping(c.screen).value, "Bravo saved notes");
    assert.equal(statusShown(c), "Contacted");
    c.fire.click(save(c));
    await c.waitFor(() => assert.match(panel(c).textContent!, /Inquiry updated/));

    const patch = writes(c);
    assert.deepEqual(patch.map((s) => s.url), [`/api/platform-admin/inquiries/${bravo}`]);
    assert.equal(patch[0].body.internalNotes, "Bravo saved notes");
    assert.equal(patch[0].body.status, "contacted");
    for (const [id, status, notes] of [[alpha, "qualified", "Alpha saved"], [bravo, "contacted", "Bravo saved notes"]] as const) {
      const row = await record(id);
      assert.deepEqual([row.status, row.internal_notes], [status, notes]);
    }
    const clean = new win.Event("beforeunload", { cancelable: true });
    win.dispatchEvent(clean);
    assert.equal(clean.defaultPrevented, false);
  });
});

it("notes, reasons, privacy drafts, messages and dialogs never transfer between records", async () => {
  const { alpha, bravo } = await pair();
  const founding = await seed("Founding Co", { type: "founding_customer" });
  const other = await seed("Other Founding Co", { type: "founding_customer" });
  await withPanel(async (c) => {
    await openRow(c, alpha, "Alpha Co");
    type(c, field(c, "input-internal-note"), "Alpha note draft");
    type(c, field(c, "input-withdraw-marketing-reason"), "Alpha withdrawal reason");
    c.fire.click(field(c, "button-toggle-new-privacy-request"));
    type(c, field(c, "input-privacy-request-reason"), "Alpha privacy draft");
    await openRow(c, bravo, "Bravo Co");
    assert.equal(c.confirms.length, 1);
    assert.equal(field(c, "input-internal-note").value, "");
    assert.equal(field(c, "input-withdraw-marketing-reason").value, "");
    missing(c, "form-new-privacy-request");
    c.fire.click(field(c, "button-toggle-new-privacy-request"));
    assert.equal(field(c, "input-privacy-request-reason").value, "");

    // Success messages stay with their record.
    type(c, field(c, "input-privacy-request-reason"), "Bravo access request");
    c.fire.click(field(c, "button-submit-privacy-request"));
    await c.waitFor(() => assert.match(field(c, "privacy-action-message").textContent!, /recorded/));
    await openRow(c, alpha, "Alpha Co");
    missing(c, "privacy-action-message");

    // Consent dialog: rebuilt empty.
    c.fire.click(field(c, "button-correct-email"));
    type(c, field(c, "input-consent-reason"), "Alpha consent reason");
    type(c, field(c, "input-consent-email"), "alpha-new@example.invalid");
    c.fire.click(field(c, "checkbox-consent-confirm"));
    await openRow(c, bravo, "Bravo Co");
    missing(c, "dialog-correct-email");
    c.fire.click(field(c, "button-correct-email"));
    assert.equal(field(c, "input-consent-reason").value, "");
    assert.equal(field(c, "input-consent-email").value, "");
    assert.equal(field(c, "checkbox-consent-confirm").checked, false);

    // Privacy fulfillment dialog: closed by a record change.
    await openRow(c, alpha, "Alpha Co");
    missing(c, "dialog-correct-email");
    await openRow(c, bravo, "Bravo Co");
    c.fire.click(panel(c).querySelector('[data-testid^="button-edit-privacy-request-"]'));
    type(c, field(c, "input-fulfillment-reason"), "Bravo fulfillment reason");
    await openRow(c, alpha, "Alpha Co");
    missing(c, "dialog-privacy-fulfillment");

    // Classification dialog: reason and confirmation reset.
    c.fire.click(field(c, "button-test-classification"));
    type(c, c.screen.getByLabelText("Classification reason"), "Alpha classification reason");
    c.fire.click(c.screen.getByRole("checkbox"));
    await openRow(c, bravo, "Bravo Co");
    missing(c, "dialog-test-classification");
    c.fire.click(field(c, "button-test-classification"));
    assert.equal(c.screen.getByLabelText("Classification reason").value, "");
    assert.equal(c.screen.getByRole("checkbox").checked, false);

    // Pipeline transition reason.
    await openRow(c, founding, "Founding Co");
    type(c, field(c, "input-stage-reason"), "Founding reason draft");
    await openRow(c, other, "Other Founding Co");
    assert.equal(field(c, "input-stage-reason").value, "");
    assert.deepEqual(writes(c).map((s) => s.url), [`/api/platform-admin/inquiries/${bravo}/privacy-requests`]);
  });
});

it("nothing can be edited before the record arrives, and late responses cannot cross records", async () => {
  const { alpha, bravo } = await pair();
  await withPanel(async (c) => {
    const alphaLoad = c.hold((m, u) => m === "GET" && u.endsWith(`/inquiries/${alpha}`));
    c.fire.click(await c.screen.findByTestId(`inquiry-row-${alpha}`));
    await c.waitFor(() => assert.equal(alphaLoad.arrived(), 1));
    assert.match(field(c, "prospect-detail-status").textContent!, /Loading record/);
    assert.equal(panel(c).querySelectorAll("button, input, textarea").length, 0);

    await openRow(c, bravo, "Bravo Co");
    alphaLoad.release();
    await settle();
    assert.equal(heading(c), "Bravo Co");
    assert.equal(scoping(c.screen).value, "Bravo saved notes");

    // A save that answers after the owner has moved on.
    await openRow(c, alpha, "Alpha Co");
    type(c, scoping(c.screen), "Alpha new scoping");
    const slowSave = c.hold((m) => m === "PATCH");
    c.fire.click(save(c));
    await c.waitFor(() => assert.equal(slowSave.arrived(), 1));
    await openRow(c, bravo, "Bravo Co");
    type(c, scoping(c.screen), "Bravo draft in progress");
    slowSave.release();
    await settle();
    assert.equal(scoping(c.screen).value, "Bravo draft in progress");
    assert.doesNotMatch(panel(c).textContent!, /Inquiry updated/);
    assert.equal(save(c).disabled, false);
    assert.equal((await record(alpha)).internal_notes, "Alpha new scoping");
    assert.equal((await record(bravo)).internal_notes, "Bravo saved notes");

    // The same for a note that finishes late.
    await openRow(c, alpha, "Alpha Co");
    const slowNote = c.hold((m, u) => u.endsWith("/notes"));
    type(c, field(c, "input-internal-note"), "Alpha appended note");
    c.fire.click(field(c, "button-append-note"));
    await c.waitFor(() => assert.equal(slowNote.arrived(), 1));
    await openRow(c, bravo, "Bravo Co");
    type(c, field(c, "input-internal-note"), "Bravo note draft");
    slowNote.release();
    await settle();
    assert.equal(field(c, "input-internal-note").value, "Bravo note draft");
    assert.doesNotMatch(panel(c).textContent!, /Internal note appended|Alpha appended note/);
    assert.doesNotMatch((await record(bravo)).internal_notes, /Alpha/);
  });
});

it("a note added while scoping is being edited is not silently overwritten", async () => {
  const { alpha } = await pair();
  await withPanel(async (c) => {
    await openRow(c, alpha, "Alpha Co");
    type(c, field(c, "input-internal-note"), "First appended note");
    c.fire.click(field(c, "button-append-note"));
    // Untouched fields follow the saved record.
    await c.waitFor(() => assert.match(scoping(c.screen).value, /First appended note/));
    assert.equal(save(c).disabled, false);

    type(c, scoping(c.screen), "Scoping edit");
    type(c, field(c, "input-internal-note"), "Second appended note");
    // The button stays disabled until the first append has fully finished.
    await c.waitFor(() => assert.equal((field(c, "button-append-note") as any).disabled, false));
    c.fire.click(field(c, "button-append-note"));
    await c.screen.findByTestId("edit-conflict");
    assert.equal(save(c).disabled, true);
    c.fire.click(c.screen.getByText("Load saved values"));
    assert.match(scoping(c.screen).value, /First appended note[\s\S]*Second appended note/);
    assert.equal(save(c).disabled, false);
  });
});

it("a held submission opens by ID past 200 same-email matches, after classification removal, and can be reviewed", async () => {
  const email = "shared-address@example.invalid";
  const old = await seed("Old Target Co", { email, notes: "Old target notes", daysAgo: 400, test: true });
  await held(old, "Old target repeat contents");
  for (let i = 0; i < 205; i++) await seed(`Newer Co ${i}`, { email });
  await withPanel(async (c) => {
    type(c, c.screen.getByPlaceholderText(/search/i), email);
    c.fire.click(c.screen.getByText("All records"));
    await c.waitFor(() => assert.equal(c.screen.getAllByTestId(/^inquiry-row-/).length, 200));
    assert.ok(!c.screen.queryByTestId(`inquiry-row-${old}`), "the target is beyond the list limit");
    c.fire.click(c.screen.getByText("Commercial records"));
    const before = c.log.length;
    await openHeld(c, old);
    await shows(c, "Old Target Co");
    assert.equal(scoping(c.screen).value, "Old target notes");
    await c.screen.findByText("Old target repeat contents");
    const opening = c.log.slice(before).map((s) => s.url);
    assert.ok(opening.includes(`/api/platform-admin/inquiries/${old}`));
    assert.ok(opening.every((u) => !/q=|%40|@/.test(u) || u.includes("?q=shared")), "opening adds no address to any URL");
    assert.ok(opening.filter((u) => u.includes(`/${old}`)).every((u) => !u.includes("shared")));

    c.fire.click(field(c, "button-test-classification"));
    type(c, c.screen.getByLabelText("Classification reason"), "Synthetic removal");
    c.fire.click(c.screen.getByRole("checkbox"));
    c.fire.click(c.screen.getByText("Remove classification", { selector: "button" }));
    await c.waitFor(() => assert.match(field(c, "held-submission-banner").textContent!, /classification removed/));
    assert.equal((await record(old)).is_test_record, false);

    await openHeld(c, old);
    assert.equal(heading(c), "Old Target Co");
    win.prompt = () => "Reviewed after removal";
    const review = c.screen.getByText("Mark reviewed").closest("button") as HTMLButtonElement;
    // Disabled until the classification removal has fully finished.
    await c.waitFor(() => assert.ok(!review.disabled));
    c.fire.click(review);
    await c.waitFor(() => missing(c, "held-submission-banner"));
    await c.screen.findByText(/Later submission, reviewed by owner/);
  });
});

it("outstanding submissions are paged, summaries carry no contents, and every payload stays reachable", async () => {
  const id = await seed("Busy Co");
  await pool.query(
    `INSERT INTO inquiry_test_record_submissions (environment, inquiry_id, submission, reviewed_at)
     SELECT 'development', $1, jsonb_build_object('requirements', 'payload ' || n), CASE WHEN n > 45 THEN now() END
       FROM generate_series(1, 57) n`, [id]);
  await withPanel(async (c) => {
    const banner = await c.screen.findByTestId("held-submission-banner");
    assert.match(banner.textContent!, /45 repeat submissions need your review/);
    assert.equal(banner.querySelectorAll("li").length, 20);
    c.fire.click(c.screen.getByText("Next"));
    await c.waitFor(() => assert.match(banner.textContent!, /Page 2 of 3/));
    c.fire.click(c.screen.getByText("Next"));
    await c.waitFor(() => assert.equal(banner.querySelectorAll("li").length, 5));

    const list = (await c.call("/api/platform-admin/inquiries")).body;
    assert.equal(list.testSubmissions, undefined);
    const summary = (await c.call("/api/platform-admin/inquiries/held-submissions")).body;
    assert.deepEqual([summary.total, summary.items.length], [45, 20]);
    assert.deepEqual(Object.keys(summary.items[0]).sort(), ["company_name", "id", "inquiry_id", "is_test_record", "submitted_at"]);
    const seen: string[] = [];
    for (let page = 1; page <= 6; page++) {
      const res = (await c.call(`/api/platform-admin/inquiries/${id}/held-submissions?page=${page}`)).body;
      assert.equal(res.total, 57);
      assert.ok(res.items.length <= 10);
      seen.push(...res.items.map((i: any) => i.submission.requirements));
    }
    assert.equal(new Set(seen).size, 57);
    assert.equal(seen[0], "payload 1", "oldest unreviewed first");
    assert.deepEqual((await c.call(`/api/platform-admin/inquiries/${id}`)).body.heldSubmissions, { pending: 45, reviewed: 12 });
  });
});

it("secondary administrators see that submissions exist but not their contents", async () => {
  const { bravo } = await pair();
  await withPanel(async (c) => {
    await openHeld(c, bravo);
    await shows(c, "Bravo Co");
    assert.match(field(c, "held-submission-restricted").textContent!, /1 awaiting review/);
    assert.doesNotMatch(c.screen.getByTestId("sales-partnerships-panel").textContent!, /Bravo repeat|held@example/);
    assert.ok(!c.screen.queryByText("Mark reviewed"));
    const denied = await c.call(`/api/platform-admin/inquiries/${bravo}/held-submissions`);
    assert.deepEqual([denied.status, denied.body.code], [403, "platform_owner_required"]);
    assert.ok(!c.log.some((s) => s.url.includes(`/${bravo}/held-submissions`)), "contents are never requested");
    for (const url of ["/api/platform-admin/inquiries", `/api/platform-admin/inquiries/${bravo}`, "/api/platform-admin/inquiries/held-submissions"]) {
      const res = await c.call(url);
      assert.equal(res.status, 200, url);
      assert.doesNotMatch(res.text, /Bravo repeat|held@example/, url);
    }
    // Privacy requests can still be recorded.
    const request = await c.call(`/api/platform-admin/inquiries/${bravo}/privacy-requests`,
      { method: "POST", body: { requestType: "access", reason: "Synthetic access request" } });
    assert.equal(request.status, 201);
  }, "admin");
});

it("record lookups refuse unauthorized and cross-environment access", async () => {
  const { alpha } = await pair();
  const { rows: [prod] } = await pool.query(
    `INSERT INTO sales_inquiries (environment, inquiry_type, first_name, last_name, business_email, company_name, requirements, dedup_hash)
     VALUES ('production','enterprise','a','b','prod@example.invalid','Production Only Co','r','prod-only') RETURNING id`);
  await held(alpha, "dev only");
  await withPanel(async (c) => {
    const urls = [`/api/platform-admin/inquiries/${alpha}`, `/api/platform-admin/inquiries/${alpha}/held-submissions`, "/api/platform-admin/inquiries/held-submissions"];
    for (const url of urls) {
      assert.equal((await c.call(url, { role: null })).status, 401, url);
      assert.equal((await c.call(url, { role: "member" })).status, 403, url);
      assert.equal((await c.call(url)).status, 200, url);
    }
    for (const url of [`/api/platform-admin/inquiries/${prod.id}`, `/api/platform-admin/inquiries/${prod.id}/held-submissions`]) {
      const res = await c.call(url);
      assert.equal(res.status, 404, url);
      assert.doesNotMatch(res.text, /Production Only/);
    }
    for (const bad of ["abc", "0", "1e3", "99999999999"]) {
      assert.equal((await c.call(`/api/platform-admin/inquiries/${bad}`)).status, 400, bad);
    }
    setInquiryEnvironmentForTests("production");
    assert.equal((await c.call(`/api/platform-admin/inquiries/${alpha}`)).status, 404);
    assert.equal((await c.call("/api/platform-admin/inquiries/held-submissions")).body.total, 0);
  }, "owner", false);
});

test.after(async () => {
  win.close();
  await pool.end();
  // Libraries loaded against the simulated DOM leave timers behind; do not wait for them.
  setTimeout(() => process.exit(), 2000).unref();
});
