/** Pricing scope is server-owned, never a client-supplied "test" flag. */
export const pricingMode = (): "test" | "live" =>
  process.env.NODE_ENV === "production" ? "live" : "test";

export function assertPricingMode(mode: unknown) {
  if (mode !== pricingMode()) {
    throw new Error("Unapproved pricing environment. Sandbox, live, and legacy unscoped terms cannot be interchanged.");
  }
}

export function catalogScope(accountId: string) {
  if (pricingMode() !== "test" || !/^acct_[A-Za-z0-9]+$/.test(accountId)) {
    throw new Error("Stripe test catalog requires a verified sandbox account.");
  }
  return `test:${accountId}`;
}
