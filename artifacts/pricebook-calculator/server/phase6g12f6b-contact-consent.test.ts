import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import esbuild from "esbuild";
import express from "express";
import { createServer } from "node:http";
import { INQUIRY_DISCLOSURE, INQUIRY_DISCLOSURE_VERSION, INQUIRY_DISCLOSURE_VERSION_HISTORY } from "@shared/inquiryConsent";
import { PRIVACY_CONTACT_EMAIL, SALES_CONTACT_EMAIL, SUPPORT_CONTACT_EMAIL } from "@shared/publicContact";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { resolveEmailConfig, scheduleNotification, setEmailTransportForTests } from "./notificationService";
import {
  hashInquiryDedup,
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";

const KINDS = ["founding_customer", "enterprise", "consultant_partner"] as const;
type Kind = (typeof KINDS)[number];
const V1 = "2026-04-prelaunch-v1";
const V2 = "2026-12-inquiry-consent-v2";
const V3 = "2026-12-inquiry-consent-v3";
const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.resolve(process.cwd(), dir), { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(file, out);
    else if (/\.(tsx?|html|json|txt|webmanifest)$/.test(file) && !file.endsWith(".test.ts")) out.push(file);
  }
  return out;
}
const appSources = () => ["client", "server", "shared"].flatMap((d) => sources(d));

test("each purpose has its own address and no application source publishes a Gmail address", () => {
  assert.equal(SALES_CONTACT_EMAIL, "hello@pricebook-calc.com");
  assert.equal(SUPPORT_CONTACT_EMAIL, "support@pricebook-calc.com");
  assert.equal(PRIVACY_CONTACT_EMAIL, "privacy@pricebook-calc.com");
  for (const file of [...appSources(), "index.html"]) {
    assert.doesNotMatch(read(file), /@gmail\.com|pricebook\.calc@/i, file);
  }
  // Addresses come from the shared constants, never retyped.
  for (const file of appSources().filter((f) => f !== path.join("shared", "publicContact.ts"))) {
    assert.doesNotMatch(read(file), /\b(hello|support|privacy)@pricebook-calc\.com/i, file);
  }
});

test("sales, support and privacy references are routed to the right address", () => {
  const faq = read("client/src/components/pricing/PricingFaqSection.tsx");
  assert.match(faq, /mailto:\$\{SALES_CONTACT_EMAIL\}/);
  assert.doesNotMatch(faq, /SUPPORT_CONTACT_EMAIL|PRIVACY_CONTACT_EMAIL/);
  const page = read("client/src/pages/Pricing.tsx");
  assert.match(page, /label="Technical and account help" email=\{SUPPORT_CONTACT_EMAIL\}/);
  assert.match(page, /label="General and sales questions" email=\{SALES_CONTACT_EMAIL\}/);
  assert.match(page, /label="Privacy and consent requests" email=\{PRIVACY_CONTACT_EMAIL\}/);
  assert.match(page, /access and deletion requests" email=\{PRIVACY_CONTACT_EMAIL\}/);
  assert.match(read("client/src/pages/AccountGates.tsx"), /mailto:\$\{SUPPORT_CONTACT_EMAIL\}/);
  assert.match(read("server/billingRoutes.ts"), /Contact support at \$\{SUPPORT_CONTACT_EMAIL\}/);
});

test("all three forms render v3 with the privacy address and unchecked choices", async () => {
  // Bundled so the project tsconfig, which points "react" at its type declarations, does not apply.
  const built = await esbuild.build({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { InquiryConsent } from "./client/src/components/pricing/InquiryConsent";
        export const render = (props) => renderToStaticMarkup(React.createElement(InquiryConsent, props));`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", tsconfigRaw: {},
    alias: { "@shared": path.resolve(process.cwd(), "shared") },
  });
  const mod = { exports: {} as { render: (props: object) => string } };
  new Function("require", "module", "exports", built.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  assert.equal(INQUIRY_DISCLOSURE_VERSION, V3);
  assert.deepEqual([...INQUIRY_DISCLOSURE_VERSION_HISTORY], [V1, V2, V3]);
  for (const kind of KINDS) {
    const html = mod.exports.render({
      kind, contactConsent: false, marketingConsent: false,
      onContactConsentChange: () => {}, onMarketingConsentChange: () => {},
    });
    assert.match(html, /email privacy@pricebook-calc\.com\./);
    assert.doesNotMatch(html, /gmail|hello@|support@/);
    assert.equal(html.split('type="checkbox"').length - 1, 2);
    assert.doesNotMatch(html, /checked=""/);
    assert.equal(html.split('required=""').length - 1, 1, "only contact consent is required");
  }
  // Apart from the address, the paragraph is the documented v2 paragraph.
  const documented = read("docs/inquiry-consent-disclosures.md");
  const v2Section = documented.slice(documented.indexOf(`## \`${V2}\``), documented.indexOf(`## \`${V1}\``));
  const v2Paragraph = v2Section.split("\n").filter((l) => l.startsWith("> ")).map((l) => l.slice(2)).join(" ");
  assert.equal(v2Paragraph.replace("pricebook.calc@gmail.com", PRIVACY_CONTACT_EMAIL), INQUIRY_DISCLOSURE.contactAndRights);
});

function payload(kind: Kind, email: string, overrides: Record<string, unknown> = {}) {
  return {
    inquiryType: kind, firstName: "Sam", lastName: "Synthetic", businessEmail: email, companyName: "Synthetic Co",
    requirements: "Synthetic consent submission", contactConsent: true, acknowledgedDisclosureVersion: V3,
    ...(kind === "founding_customer" ? { tenantCountLabel: "1 location", interestedPlanId: "growth", preferredInterval: "annual" }
      : kind === "enterprise" ? { tenantCountLabel: "5–10 locations" } : { currentClientTenants: 3 }),
    ...overrides,
  };
}

async function withApp(run: (submit: (body: object) => Promise<Response>) => Promise<void>) {
  await initializeBillingFoundation();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = TRUE WHERE id = 1`);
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

test("v1 and v2 submissions are refused; v3 is accepted with marketing still independent", async () => {
  await withApp(async (submit) => {
    for (const kind of KINDS) {
      const stale = `stale-${kind}@example.invalid`;
      for (const version of [V1, V2]) {
        assert.equal((await submit(payload(kind, stale, { acknowledgedDisclosureVersion: version }))).status, 400, `${kind} ${version}`);
      }
      assert.equal((await rowsFor(stale)).length, 0);
      for (const marketing of [false, true]) {
        const email = `v3-${marketing}-${kind}@example.invalid`;
        assert.equal((await submit(payload(kind, email, { marketingConsent: marketing }))).status, 202);
        const [row] = await rowsFor(email);
        assert.equal(row.disclosure_version, V3);
        assert.equal(row.contact_consent, true);
        assert.equal(row.marketing_consent, marketing);
      }
    }
  });
});

test("v1 and v2 evidence and existing marketing consent survive the address change", async () => {
  await withApp(async (submit) => {
    for (const version of [V1, V2]) {
      for (const kind of KINDS) {
        const email = `kept-${version}-${kind}@example.invalid`;
        await pool.query(
          `INSERT INTO sales_inquiries (environment, inquiry_type, first_name, last_name, business_email, company_name,
             requirements, contact_consent, marketing_consent, original_marketing_consent, consent_recorded_at,
             disclosure_version, dedup_hash)
           VALUES ('development', $1, 'Sam', 'Synthetic', $2, 'Synthetic Co', 'Historical', TRUE, TRUE, TRUE,
             now() - interval '30 days', $3, $4)`,
          [kind, email, version, hashInquiryDedup("development", kind, email, "Synthetic Co")],
        );
        const [before] = await rowsFor(email);
        assert.equal((await submit(payload(kind, email))).status, 202);
        const after = await rowsFor(email);
        assert.equal(after.length, 1);
        assert.equal(after[0].duplicate_submission_count, before.duplicate_submission_count + 1);
        assert.deepEqual(
          { ...after[0], duplicate_submission_count: before.duplicate_submission_count, last_duplicate_at: before.last_duplicate_at },
          before,
        );
      }
    }
  });
});

function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(entries)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(values);
  try { run(); } finally { apply(saved); }
}

test("Reply-To comes from the environment only", () => {
  withEnv({ RESEND_REPLY_TO: "  support@pricebook-calc.com " }, () => {
    assert.equal(resolveEmailConfig().replyToAddress, "support@pricebook-calc.com");
  });
  withEnv({ RESEND_REPLY_TO: "other@test-isolated.invalid" }, () => {
    assert.equal(resolveEmailConfig().replyToAddress, "other@test-isolated.invalid");
  });
  withEnv({ RESEND_REPLY_TO: undefined }, () => assert.equal(resolveEmailConfig().replyToAddress, null));
  const service = read("server/notificationService.ts");
  assert.doesNotMatch(service, /SUPPORT_CONTACT_EMAIL|publicContact/);
});

test("production delivery stays suppressed with the new Reply-To", () => {
  for (const mode of ["test_allowlist", "mock", "live", undefined]) {
    withEnv({ NODE_ENV: "production", EMAIL_DELIVERY_MODE: mode, RESEND_REPLY_TO: SUPPORT_CONTACT_EMAIL }, () => {
      const config = resolveEmailConfig();
      assert.equal(config.deliveryMode, "suppressed", String(mode));
      assert.equal(config.productionDeliveryLocked, true);
    });
  }
});

test("the configured Reply-To is what the email provider receives", async () => {
  await initializeBillingFoundation();
  const sent: Array<string | null | undefined> = [];
  setEmailTransportForTests({
    async send(params) {
      sent.push(params.replyTo);
      return { ok: true, status: 200, messageId: `synthetic-${sent.length}` };
    },
  });
  const saved = { replyTo: process.env.RESEND_REPLY_TO, allow: process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST };
  try {
    process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = "reply-to@example.invalid";
    for (const [key, address] of [["a", SUPPORT_CONTACT_EMAIL], ["b", "other@test-isolated.invalid"]]) {
      process.env.RESEND_REPLY_TO = address;
      await scheduleNotification({
        businessEventKey: `6b-reply-to:${key}`,
        notificationType: "connectivity_test",
        recipientEmail: "reply-to@example.invalid",
        templateData: {},
        overrideModeForTest: "test_allowlist",
      });
    }
    assert.deepEqual(sent, [SUPPORT_CONTACT_EMAIL, "other@test-isolated.invalid"]);
  } finally {
    setEmailTransportForTests(null);
    for (const [key, value] of [["RESEND_REPLY_TO", saved.replyTo], ["EMAIL_TEST_RECIPIENT_ALLOWLIST", saved.allow]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
