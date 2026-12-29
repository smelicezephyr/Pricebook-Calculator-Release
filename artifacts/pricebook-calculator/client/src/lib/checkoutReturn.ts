/**
 * What the address says about a return from Stripe Checkout. It is never proof of payment or of access: the
 * workspace in it is only compared with the workspace the server says is selected.
 */
export interface CheckoutReturn {
  outcome: "returned" | "canceled";
  /** Null when the address does not say, so the checkout cannot be matched to any workspace. */
  workspaceId: number | null;
}

export function readCheckoutReturn(search: string): CheckoutReturn | null {
  const params = new URLSearchParams(search);
  const outcome = params.get("checkout");
  if (outcome !== "returned" && outcome !== "canceled") return null;
  const workspace = params.get("workspace") ?? "";
  return { outcome, workspaceId: /^[1-9]\d{0,9}$/.test(workspace) ? Number(workspace) : null };
}

export const checkoutReturnQuery = (r: CheckoutReturn) => `?checkout=${r.outcome}&workspace=${r.workspaceId}`;

/** The return belongs to a different (or unknown) workspace than the one selected now. */
export const isForOtherWorkspace = (r: CheckoutReturn | null, selectedWorkspaceId: number) =>
  r !== null && r.workspaceId !== selectedWorkspaceId;
