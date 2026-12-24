import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { createServer } from "node:http";
import { INQUIRY_DISCLOSURE_VERSION, INQUIRY_DISCLOSURE_VERSION_HISTORY } from "@shared/inquiryConsent";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  hashInquiryDedup,
  marketingSuppressionEmailHash,
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  resolveRateLimitHmacSecret,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";

const KINDS = ["founding_customer", "enterprise", "consultant_partner"] as const;
type Kind = (typeof KINDS)[number];
const V1 = "2026-04-prelaunch-v1";

function payload(kind: Kind, email: string, overrides: Record<string, unknown> = {}) {
  return {
    inquiryType: kind, firstName: "Sam", lastName: "Synthetic", businessEmail: email, companyName: "Synthetic Co",
    requirements: "Synthetic consent submission", contactConsent: true,
    acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
    ...(kind === "founding_customer" ? { tenantCountLabel: "1 location", interestedPlanId: "growth", preferredInterval: "annual" }
      : kind === "enterprise" ? { tenantCountLabel: "5–10 locations" } : { currentClientTenants: 3 }),
    ...overrides,
  };
}

async function withApp(waitlistOpen: boolean, run: (submit: (body: object) => Promise<Response>) => Promise<void>) {
  await initializeBillingFoundation();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = $1 WHERE id = 1`, [waitlistOpen]);
  await pool.query(`UPDATE promotional_campaigns SET waitlist_enabled = TRUE, lifecycle_state = 'approved' WHERE campaign_key = 'founding-customer-2026'`);
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  });
  await resetInquiryRateLimitsForTests();
  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json());
  registerSalesInquiries(app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/public/inquiries`;
  try {
    await run((body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
}

const rowsFor = async (email: string) =>
  (await pool.query(`SELECT * FROM sales_inquiries WHERE business_email = $1 ORDER BY id`, [email])).rows;

for (const kind of KINDS) {
  test(`${kind}: contact consent and the shown disclosure version are required, never inferred`, async () => {
    await withApp(true, async (submit) => {
      const email = `refused-${kind}@example.invalid`;
      const refused: Array<[string, Record<string, unknown>]> = [
        ["omitted", { contactConsent: undefined }],
        ["false", { contactConsent: false }],
        ["string", { contactConsent: "true" }],
        ["null", { contactConsent: null }],
        ["no version", { acknowledgedDisclosureVersion: undefined }],
        ["stale version", { acknowledgedDisclosureVersion: V1 }],
        ["marketing as string", { marketingConsent: "true" }],
        ["client-set stored version", { disclosureVersion: INQUIRY_DISCLOSURE_VERSION }],
      ];
      for (const [label, overrides] of refused) {
        const res = await submit(payload(kind, email, overrides));
        assert.equal(res.status, 400, label);
      }
      assert.equal((await rowsFor(email)).length, 0);
    });
  });

  test(`${kind}: marketing is optional, recorded only on explicit opt-in, with the current version`, async () => {
    await withApp(true, async (submit) => {
      for (const [label, value, expected] of [["omitted", undefined, false], ["false", false, false], ["true", true, true]] as const) {
        const email = `marketing-${label}-${kind}@example.invalid`;
        assert.equal((await submit(payload(kind, email, { marketingConsent: value }))).status, 202, label);
        const [row] = await rowsFor(email);
        assert.equal(row.contact_consent, true);
        assert.equal(row.marketing_consent, expected, label);
        assert.equal(row.original_marketing_consent, expected, label);
        assert.equal(row.disclosure_version, INQUIRY_DISCLOSURE_VERSION);
        assert.ok(row.consent_recorded_at);
      }
    });
  });

  test(`${kind}: a duplicate never rewrites historical evidence or restores withdrawn marketing consent`, async () => {
    await withApp(true, async (submit) => {
      const email = `history-${kind}@example.invalid`;
      await pool.query(
        `INSERT INTO sales_inquiries (environment, inquiry_type, first_name, last_name, business_email, company_name,
           requirements, contact_consent, marketing_consent, original_marketing_consent, marketing_consent_withdrawn_at,
           consent_recorded_at, disclosure_version, dedup_hash)
         VALUES ('development', $1, 'Sam', 'Synthetic', $2, 'Synthetic Co', 'Historical', TRUE, FALSE, TRUE,
           now() - interval '1 day', now() - interval '30 days', $3, $4)`,
        [kind, email, V1, hashInquiryDedup("development", kind, email, "Synthetic Co")],
      );
      await pool.query(
        `INSERT INTO marketing_consent_suppressions (environment, email_hash, reason) VALUES ('development', $1, 'Synthetic withdrawal')`,
        [marketingSuppressionEmailHash(email)],
      );
      const [before] = await rowsFor(email);
      assert.equal((await submit(payload(kind, email, { marketingConsent: true }))).status, 202);
      const after = await rowsFor(email);
      assert.equal(after.length, 1);
      assert.deepEqual(
        { ...after[0], duplicate_submission_count: before.duplicate_submission_count, last_duplicate_at: before.last_duplicate_at },
        before,
      );
      assert.equal(after[0].duplicate_submission_count, before.duplicate_submission_count + 1);

      // A further submission from the same address under another company is a new record, still suppressed.
      assert.equal((await submit(payload(kind, email, { companyName: "Another Co", marketingConsent: true }))).status, 202);
      const fresh = (await rowsFor(email))[1];
      assert.equal(fresh.marketing_consent, false);
      assert.equal(fresh.original_marketing_consent, true);
      assert.ok(fresh.marketing_consent_withdrawn_at);
    });
  });

  test(`${kind}: a suppression in another environment does not apply`, async () => {
    await withApp(true, async (submit) => {
      const email = `isolated-${kind}@example.invalid`;
      await pool.query(
        `INSERT INTO marketing_consent_suppressions (environment, email_hash, reason) VALUES ('production', $1, 'Synthetic withdrawal')`,
        [marketingSuppressionEmailHash(email)],
      );
      assert.equal((await submit(payload(kind, email, { marketingConsent: true }))).status, 202);
      const [row] = await rowsFor(email);
      assert.equal(row.environment, "development");
      assert.equal(row.marketing_consent, true);
    });
  });
}

test("current availability: the waitlist switch closes Founding Customer only", async () => {
  await withApp(false, async (submit) => {
    assert.equal((await submit(payload("founding_customer", "closed-f@example.invalid"))).status, 403);
    assert.equal((await submit(payload("enterprise", "closed-e@example.invalid"))).status, 202);
    assert.equal((await submit(payload("consultant_partner", "closed-p@example.invalid"))).status, 202);
  });
  // Production stops all three without a dedicated rate-limit secret, whatever the waitlist switch says.
  assert.throws(() => resolveRateLimitHmacSecret({ NODE_ENV: "production", SESSION_SECRET: "x".repeat(64) }, "production"));
});

test("all three forms use one disclosure component with unchecked choices", () => {
  const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
  const page = read("client/src/pages/Pricing.tsx");
  assert.equal(page.split("<InquiryConsent").length - 1, 1);
  assert.match(page, /\[contactConsent, setContactConsent\] = useState\(false\)/);
  assert.match(page, /\[marketingConsent, setMarketingConsent\] = useState\(false\)/);
  assert.match(page, /setContactConsent\(false\);\s+setMarketingConsent\(false\);/);
  assert.equal(page.split("...consent,").length - 1, 3);
  const component = read("client/src/components/pricing/InquiryConsent.tsx");
  assert.equal(component.split("required\n").length - 1, 1, "only contact consent is required");
  assert.equal(/defaultChecked/.test(component + page), false);
  assert.deepEqual([...INQUIRY_DISCLOSURE_VERSION_HISTORY], [V1, "2026-12-inquiry-consent-v2", INQUIRY_DISCLOSURE_VERSION]);
});
