/** While Reversal is held (6G.12F.6C.1A.8B): a warning before every bulk push, and no advertised rollback. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const WARNING = "Automatic rollback is temporarily unavailable. Review your changes carefully before continuing. Corrections may require manual updates in ServiceTitan.";

test("both bulk push confirmations show the rollback warning", () => {
  const read = (path: string) => readFileSync(path, "utf8");
  const page = read("client/src/pages/PushToServiceTitan.tsx");
  assert.ok(read("client/src/components/BulkPushConfirm.tsx").includes(WARNING));
  assert.equal(page.match(/<BulkPushConfirm/g)?.length, 2);
  assert.doesNotMatch(page, /onClick=\{handle(Repair)?Push\}/, "no bulk push button submits without confirming");
});

test("customer-facing plan content no longer advertises rollback and keeps price-change history", async () => {
  const billing = await import("../shared/billing");
  const page = readFileSync("client/src/pages/Pricing.tsx", "utf8") + readFileSync("client/src/components/pricing/PricingFaqSection.tsx", "utf8");
  const content = JSON.stringify([billing.COMMERCIAL_PLAN_CATALOG.starter.highlights, billing.COMMERCIAL_PLAN_CATALOG.growth.highlights,
    billing.COMMERCIAL_PLAN_CATALOG.pro.highlights, billing.COMMERCIAL_FEATURE_COMPARISON, billing.COMMERCIAL_PRICING_FAQS]) + page;
  assert.doesNotMatch(content, /roll ?back|revert|undo/i);
  assert.match(content, /price[- ]change history/i);
  assert.equal(billing.COMMERCIAL_PLAN_CATALOG.growth.features.controlledRollback, true, "entitlement kept");
});
