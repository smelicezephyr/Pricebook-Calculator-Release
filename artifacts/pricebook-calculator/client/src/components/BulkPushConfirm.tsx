import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AlertTriangle } from "lucide-react";

export const ROLLBACK_WARNING =
  "Automatic rollback is temporarily unavailable. Review your changes carefully before continuing. Corrections may require manual updates in ServiceTitan.";

/** The last step before a bulk reprice is submitted, for installation and repair alike. */
export function BulkPushConfirm({ open, title, summary, excluded, onCancel, onConfirm }: {
  open: boolean; title: string; summary: string; excluded: string[]; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <AlertDialogContent className="max-h-[90vh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{summary}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2 text-sm" data-testid="text-push-scope">
          <p>Only services in the categories you ticked are included. A service that is also in an unticked category is still included.</p>
          {excluded.length > 0 && (
            <div data-testid="text-excluded-categories">
              <p className="font-medium">Left out, although a category above {excluded.length === 1 ? "it" : "them"} is ticked:</p>
              <ul className="mt-1 max-h-32 overflow-y-auto list-disc pl-5 break-words">
                {excluded.map((name, i) => <li key={i}>{name}</li>)}
              </ul>
            </div>
          )}
        </div>
        <div role="alert" className="flex gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" data-testid="text-rollback-warning">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <p>{ROLLBACK_WARNING}</p>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="button-bulk-push-cancel">Go Back</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} data-testid="button-bulk-push-confirm">Push Prices</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
