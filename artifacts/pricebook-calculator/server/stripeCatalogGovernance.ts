import type { Express } from "express";
import { pool } from "./db";
import { getStripeTestContext } from "./stripeClient";
import { requireSuperAdmin } from "./platformSecurity";

export const AUTHORIZED_SANDBOX_MAX_PRODUCTS = 18;
export const AUTHORIZED_SANDBOX_MAX_PRICES = 34;
export const AUTHORIZED_SANDBOX_MAX_CHECKOUT_SESSIONS = 15;

export interface CatalogDriftItem {
  kind: "matched" | "missing" | "unexpected" | "amount_mismatch" | "interval_mismatch" | "product_mismatch" | "environment_mismatch" | "inactive" | "promo_mismatch";
  resourceType: "price" | "product" | "coupon";
  localKey: string;
  stripeId: string | null;
  detail: string;
}

export interface CatalogDriftReport {
  accountId: string;
  environment: "test";
  checkedAt: string;
  hasDrift: boolean;
  summary: {
    matched: number;
    missing: number;
    unexpected: number;
    mismatches: number;
    inactive: number;
  };
  items: CatalogDriftItem[];
}

export interface SyncResourcePreview {
  accountId: string;
  environment: "test";
  providerInventoryComplete: boolean;
  currentInventory: {
    activeProducts: number;
    inactiveProducts: number;
    activePrices: number;
    inactivePrices: number;
    coupons: number;
    activeSubscriptions: number;
    cumulativeCheckoutSessions: number;
  };
  authorizedBudget: {
    maxProducts: number;
    maxPrices: number;
    maxCheckoutSessions: number;
  };
  proposedDelta: {
    newProducts: number;
    newPrices: number;
    newCoupons: number;
    reusablePrices: number;
  };
  projectedInventory: {
    totalProducts: number;
    totalPrices: number;
  };
  canProceed: boolean;
  conflicts: string[];
  legacyDependencies: {
    legacyProductsCount: number;
    legacyPricesCount: number;
    activeTestSubscriptions: number;
  };
}

/**
 * Pure drift evaluation helper so automated tests can verify every drift category
 * deterministically without live Stripe network calls.
 */
export function evaluateCatalogDrift(params: {
  accountId: string;
  localMappings: Array<{
    terms_key: string;
    interval: string;
    component: string;
    stripe_price_id: string;
    pricing_mode: string;
    expected_unit_amount: number | null;
  }>;
  stripePrices: Array<{
    id: string;
    product: string;
    unit_amount: number | null;
    currency: string;
    active: boolean;
    livemode: boolean;
    recurring?: { interval?: string } | null;
    metadata?: Record<string, string> | null;
  }>;
  localPromoMappings: Array<{
    campaign_version_id: number;
    stripe_coupon_id: string;
    pricing_mode: string;
    expected_percent_off: number;
    expected_duration_months: number;
    expected_product_ids: string[];
  }>;
  stripeCoupons: Array<{
    id: string;
    percent_off: number | null;
    duration: string;
    duration_in_months: number | null;
    valid: boolean;
    livemode: boolean;
    applies_to?: { products?: string[] } | null;
  }>;
}): CatalogDriftReport {
  const items: CatalogDriftItem[] = [];
  const priceById = new Map(params.stripePrices.map((p) => [p.id, p]));
  const mappedPriceIds = new Set<string>();

  for (const m of params.localMappings) {
    mappedPriceIds.add(m.stripe_price_id);
    const localKey = `${m.terms_key}:${m.interval}:${m.component}`;
    const sp = priceById.get(m.stripe_price_id);
    if (!sp) {
      items.push({ kind: "missing", resourceType: "price", localKey, stripeId: m.stripe_price_id, detail: "Mapped Stripe Price ID not found in Stripe account." });
      continue;
    }
    if (sp.livemode) {
      items.push({ kind: "environment_mismatch", resourceType: "price", localKey, stripeId: sp.id, detail: "Live-mode Stripe price mapped in test catalog." });
      continue;
    }
    if (!sp.active) {
      items.push({ kind: "inactive", resourceType: "price", localKey, stripeId: sp.id, detail: "Stripe price is inactive." });
      continue;
    }
    const expectedInterval = m.interval === "annual" ? "year" : "month";
    if (sp.recurring?.interval && sp.recurring.interval !== expectedInterval) {
      items.push({ kind: "interval_mismatch", resourceType: "price", localKey, stripeId: sp.id, detail: `Expected interval '${expectedInterval}', found '${sp.recurring.interval}'.` });
      continue;
    }
    if (m.expected_unit_amount !== null && sp.unit_amount !== m.expected_unit_amount) {
      items.push({ kind: "amount_mismatch", resourceType: "price", localKey, stripeId: sp.id, detail: `Expected ${m.expected_unit_amount} cents, found ${sp.unit_amount} cents.` });
      continue;
    }
    items.push({ kind: "matched", resourceType: "price", localKey, stripeId: sp.id, detail: `Matched (${sp.unit_amount} ${sp.currency}/${sp.recurring?.interval ?? "one-time"}).` });
  }

  for (const sp of params.stripePrices) {
    if (!mappedPriceIds.has(sp.id) && sp.active) {
      items.push({ kind: "unexpected", resourceType: "price", localKey: sp.metadata?.terms_key ?? "unmapped", stripeId: sp.id, detail: "Active Stripe price exists without a local billing_stripe_prices mapping." });
    }
  }

  const couponById = new Map(params.stripeCoupons.map((c) => [c.id, c]));
  for (const pm of params.localPromoMappings) {
    const localKey = `promo-version:${pm.campaign_version_id}`;
    const sc = couponById.get(pm.stripe_coupon_id);
    if (!sc) {
      items.push({ kind: "missing", resourceType: "coupon", localKey, stripeId: pm.stripe_coupon_id, detail: "Mapped Stripe coupon not found in Stripe account." });
      continue;
    }
    if (sc.livemode) {
      items.push({ kind: "environment_mismatch", resourceType: "coupon", localKey, stripeId: sc.id, detail: "Live-mode coupon mapped in test mode." });
      continue;
    }
    const actualProds = [...(sc.applies_to?.products ?? [])].sort();
    const expectedProds = [...pm.expected_product_ids].sort();
    const prodsMatch = actualProds.length === expectedProds.length && actualProds.every((p, i) => p === expectedProds[i]);
    if (sc.percent_off !== pm.expected_percent_off || sc.duration_in_months !== pm.expected_duration_months || !prodsMatch) {
      items.push({
        kind: "promo_mismatch",
        resourceType: "coupon",
        localKey,
        stripeId: sc.id,
        detail: `Coupon configuration differs from approved campaign version (expected ${pm.expected_percent_off}% for ${pm.expected_duration_months}m on ${expectedProds.length} base products).`,
      });
      continue;
    }
    items.push({ kind: "matched", resourceType: "coupon", localKey, stripeId: sc.id, detail: `Matched (${sc.percent_off}% off, ${sc.duration_in_months}m, ${actualProds.length} restricted products).` });
  }

  const summary = {
    matched: items.filter((i) => i.kind === "matched").length,
    missing: items.filter((i) => i.kind === "missing").length,
    unexpected: items.filter((i) => i.kind === "unexpected").length,
    mismatches: items.filter((i) => ["amount_mismatch", "interval_mismatch", "product_mismatch", "environment_mismatch", "promo_mismatch"].includes(i.kind)).length,
    inactive: items.filter((i) => i.kind === "inactive").length,
  };

  return {
    accountId: params.accountId,
    environment: "test",
    checkedAt: new Date().toISOString(),
    hasDrift: summary.missing > 0 || summary.unexpected > 0 || summary.mismatches > 0 || summary.inactive > 0,
    summary,
    items,
  };
}

/**
 * Pure resource-budget validator for pre-sync preview (Section 19).
 */
export function evaluateSyncBudget(params: {
  providerInventoryComplete: boolean;
  currentTotalProducts: number;
  currentTotalPrices: number;
  proposedNewProducts: number;
  proposedNewPrices: number;
  maxProducts?: number;
  maxPrices?: number;
}): { canProceed: boolean; conflicts: string[]; projectedProducts: number; projectedPrices: number } {
  const maxP = params.maxProducts ?? AUTHORIZED_SANDBOX_MAX_PRODUCTS;
  const maxPr = params.maxPrices ?? AUTHORIZED_SANDBOX_MAX_PRICES;
  const projectedProducts = params.currentTotalProducts + params.proposedNewProducts;
  const projectedPrices = params.currentTotalPrices + params.proposedNewPrices;
  const conflicts: string[] = [];

  if (!params.providerInventoryComplete) {
    conflicts.push("Provider inventory response was incomplete (paginated/truncated); cannot verify remaining sandbox capacity.");
  }
  if (projectedProducts > maxP) {
    conflicts.push(`Projected products (${projectedProducts}) exceed authorized sandbox budget (${maxP}).`);
  }
  if (projectedPrices > maxPr) {
    conflicts.push(`Projected prices (${projectedPrices}) exceed authorized sandbox budget (${maxPr}).`);
  }
  return { canProceed: conflicts.length === 0, conflicts, projectedProducts, projectedPrices };
}

export async function detectStripeCatalogDrift(): Promise<CatalogDriftReport> {
  const { stripe, accountId } = await getStripeTestContext();
  const [pricesRes, couponsRes] = await Promise.all([
    stripe.prices.list({ limit: 100 }),
    stripe.coupons.list({ limit: 100, expand: ["data.applies_to"] }),
  ]);

  const { rows: localRows } = await pool.query(
    `SELECT bsp.terms_key, bsp.interval, bsp.component, bsp.stripe_price_id, bsp.pricing_mode,
            bpv.pricing AS version_pricing
     FROM billing_stripe_prices bsp
     LEFT JOIN billing_price_versions bpv ON bsp.terms_key = 'version:' || bpv.id::text
     WHERE bsp.pricing_mode = 'test' AND bsp.stripe_account_id = $1`,
    [accountId],
  );

  const localMappings = localRows.map((r: any) => {
    let expected: number | null = null;
    if (r.version_pricing && r.version_pricing[r.interval]) {
      expected = r.version_pricing[r.interval][`${r.component}Cents`] ?? null;
    }
    return {
      terms_key: r.terms_key,
      interval: r.interval,
      component: r.component,
      stripe_price_id: r.stripe_price_id,
      pricing_mode: r.pricing_mode,
      expected_unit_amount: expected,
    };
  });

  const { rows: promoRows } = await pool.query(
    `SELECT pm.campaign_version_id, pm.stripe_coupon_id, pm.pricing_mode, pm.applies_to_product_ids,
            v.discount_percent, v.duration_months
     FROM promotional_provider_mappings pm
     JOIN promotional_campaign_versions v ON v.id = pm.campaign_version_id
     WHERE pm.pricing_mode = 'test' AND pm.stripe_account_id = $1`,
    [accountId],
  );

  const localPromoMappings = promoRows.map((r: any) => ({
    campaign_version_id: Number(r.campaign_version_id),
    stripe_coupon_id: r.stripe_coupon_id,
    pricing_mode: r.pricing_mode,
    expected_percent_off: Number(r.discount_percent),
    expected_duration_months: Number(r.duration_months),
    expected_product_ids: Array.isArray(r.applies_to_product_ids) ? r.applies_to_product_ids : [],
  }));

  return evaluateCatalogDrift({
    accountId,
    localMappings,
    stripePrices: pricesRes.data.map((p) => ({
      id: p.id,
      product: typeof p.product === "string" ? p.product : p.product.id,
      unit_amount: p.unit_amount,
      currency: p.currency,
      active: p.active,
      livemode: p.livemode,
      recurring: p.recurring,
      metadata: p.metadata,
    })),
    localPromoMappings,
    stripeCoupons: couponsRes.data.map((c) => ({
      id: c.id,
      percent_off: c.percent_off,
      duration: c.duration,
      duration_in_months: c.duration_in_months,
      valid: c.valid,
      livemode: c.livemode,
      applies_to: c.applies_to,
    })),
  });
}

export async function previewStripeCatalogSync(): Promise<SyncResourcePreview> {
  const { stripe, accountId } = await getStripeTestContext();
  const [prodsActive, prodsInactive, pricesActive, pricesInactive, coupons, subs, sessions] = await Promise.all([
    stripe.products.list({ limit: 100, active: true }),
    stripe.products.list({ limit: 100, active: false }),
    stripe.prices.list({ limit: 100, active: true }),
    stripe.prices.list({ limit: 100, active: false }),
    stripe.coupons.list({ limit: 100 }),
    stripe.subscriptions.list({ limit: 100, status: "active" }),
    stripe.checkout.sessions.list({ limit: 100 }),
  ]);

  const complete = !prodsActive.has_more && !prodsInactive.has_more && !pricesActive.has_more && !pricesInactive.has_more;

  // Count unsynced approved test versions
  const { rows: unsyncedVersions } = await pool.query(
    `SELECT id, plan_id FROM billing_price_versions
     WHERE pricing_mode = 'test' AND state IN ('approved', 'scheduled') AND sync_status <> 'synced'`,
  );

  let proposedNewProducts = 0;
  let proposedNewPrices = 0;
  for (const v of unsyncedVersions) {
    if (v.plan_id === "starter" || v.plan_id === "growth") {
      proposedNewProducts += 1;
      proposedNewPrices += 2;
    } else if (v.plan_id === "pro") {
      proposedNewProducts += 2;
      proposedNewPrices += 4;
    } else if (v.plan_id === "consultant_partner") {
      proposedNewProducts += 2;
      proposedNewPrices += 2;
    }
  }

  const currentTotalProducts = prodsActive.data.length + prodsInactive.data.length;
  const currentTotalPrices = pricesActive.data.length + pricesInactive.data.length;
  const budget = evaluateSyncBudget({
    providerInventoryComplete: complete,
    currentTotalProducts,
    currentTotalPrices,
    proposedNewProducts,
    proposedNewPrices,
  });

  const legacyProductsCount = prodsActive.data.filter((p) => ["individual", "business"].includes(p.metadata?.plan_id ?? "")).length;
  const legacyPricesCount = pricesActive.data.filter((p) => ["individual", "business"].includes(p.metadata?.plan_id ?? "")).length;

  return {
    accountId,
    environment: "test",
    providerInventoryComplete: complete,
    currentInventory: {
      activeProducts: prodsActive.data.length,
      inactiveProducts: prodsInactive.data.length,
      activePrices: pricesActive.data.length,
      inactivePrices: pricesInactive.data.length,
      coupons: coupons.data.length,
      activeSubscriptions: subs.data.length,
      cumulativeCheckoutSessions: sessions.data.length,
    },
    authorizedBudget: {
      maxProducts: AUTHORIZED_SANDBOX_MAX_PRODUCTS,
      maxPrices: AUTHORIZED_SANDBOX_MAX_PRICES,
      maxCheckoutSessions: AUTHORIZED_SANDBOX_MAX_CHECKOUT_SESSIONS,
    },
    proposedDelta: {
      newProducts: proposedNewProducts,
      newPrices: proposedNewPrices,
      newCoupons: coupons.data.length === 0 ? 1 : 0,
      reusablePrices: pricesActive.data.length,
    },
    projectedInventory: {
      totalProducts: budget.projectedProducts,
      totalPrices: budget.projectedPrices,
    },
    canProceed: budget.canProceed,
    conflicts: budget.conflicts,
    legacyDependencies: {
      legacyProductsCount,
      legacyPricesCount,
      activeTestSubscriptions: subs.data.length,
    },
  };
}

export function registerStripeCatalogGovernance(app: Express) {
  app.get("/api/platform-admin/billing/provider/drift", requireSuperAdmin, async (_req, res) => {
    try {
      res.json(await detectStripeCatalogDrift());
    } catch (err: any) {
      res.status(500).json({ message: err.message ?? "Unable to compute Stripe catalog drift." });
    }
  });

  app.get("/api/platform-admin/billing/provider/sync-preview", requireSuperAdmin, async (_req, res) => {
    try {
      res.json(await previewStripeCatalogSync());
    } catch (err: any) {
      res.status(500).json({ message: err.message ?? "Unable to compute Stripe pre-sync preview." });
    }
  });
}
