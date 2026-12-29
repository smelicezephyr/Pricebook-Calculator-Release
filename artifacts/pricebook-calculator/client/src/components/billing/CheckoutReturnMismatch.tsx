import { Button } from "@/components/ui/button";
import type { CheckoutReturn } from "@/lib/checkoutReturn";

/** Shown instead of billing controls until the user chooses which workspace to work in. */
export default function CheckoutReturnMismatch({ result, origin, selectedName, busy, onSwitch, onStay }: {
  result: CheckoutReturn;
  /** The checkout's workspace, only if the user can still open it. */
  origin: { id: number; name: string } | null;
  selectedName: string;
  busy: boolean;
  onSwitch: (workspaceId: number) => void;
  onStay: () => void;
}) {
  return (
    <section role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-5 space-y-3 text-sm text-amber-950" data-testid="card-checkout-other-workspace">
      <h2 className="text-base font-semibold">This checkout was not for the selected workspace</h2>
      <p>
        {result.outcome === "canceled" ? "You canceled a checkout" : "You returned from a checkout"}
        {origin ? <> for <strong>{origin.name}</strong></> : " that we can't match to a workspace you can open"}
        , but <strong>{selectedName}</strong> is selected now.
      </p>
      <p>Nothing was changed in {selectedName}. Billing controls are hidden until you choose.</p>
      <div className="flex flex-wrap gap-2">
        {origin && (
          <Button size="sm" disabled={busy} onClick={() => onSwitch(origin.id)} data-testid="button-switch-to-checkout-workspace">
            Switch to {origin.name}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy} onClick={onStay} data-testid="button-stay-in-workspace">
          Continue in {selectedName}
        </Button>
      </div>
    </section>
  );
}
