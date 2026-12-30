import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/** `blocks`: the outcome is unknown, so the form can't be submitted again until this is acknowledged. */
export interface Notice { title: string; description: string; blocks: boolean }

export function CreationNotice({ notice, onDismiss }: { notice: Notice | null; onDismiss: () => void }) {
  if (!notice) return null;
  return (
    <Alert variant="destructive" data-testid="alert-creation-notice">
      <AlertTitle>{notice.title}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>{notice.description}</p>
        <Button type="button" variant="outline" size="sm" className="h-auto whitespace-normal text-left" onClick={onDismiss} data-testid="button-dismiss-creation-notice">
          {notice.blocks ? "I have checked ServiceTitan" : "Dismiss"}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
