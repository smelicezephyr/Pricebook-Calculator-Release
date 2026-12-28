import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import WorkspaceChangedNotice from "@/components/WorkspaceChangedNotice";
import { useToast } from "@/hooks/use-toast";
import { workspaceMutation, WorkspaceContextChangedError } from "@/lib/workspaceContext";

interface Preview { workspaceId: number; workspaceName: string; quoteCount: number }

/** The only way to clear quote history: names the workspace and count, then deletes exactly what was confirmed. */
export default function ClearQuoteHistory({ workspaceId, trigger, confirmTestId }: {
  workspaceId: number;
  trigger: (pending: boolean) => ReactNode;
  confirmTestId: string;
}) {
  const [open, setOpen] = useState(false);
  const [refused, setRefused] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const preview = useQuery<Preview>({
    queryKey: ["/api/quote-history/clear-preview", workspaceId],
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      const res = await fetch("/api/quote-history/clear-preview", { credentials: "include" });
      if (!res.ok) throw new Error("Could not load the quote history.");
      const body: Preview = await res.json();
      if (body.workspaceId !== workspaceId) throw new WorkspaceContextChangedError();
      return body;
    },
  });
  const clear = useMutation({
    mutationFn: (shown: Preview) => workspaceMutation("DELETE", "/api/quotes", shown.workspaceId,
      { expectedQuoteCount: shown.quoteCount, confirmed: true }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
      toast({ title: "Cleared", description: "The saved quotes were deleted." });
    },
    onError: (error) => {
      if (error instanceof WorkspaceContextChangedError) setRefused(true);
      else toast({ title: "Nothing was deleted", description: error.message, variant: "destructive" });
    },
  });

  if (refused || preview.error instanceof WorkspaceContextChangedError) {
    return <WorkspaceChangedNotice message="Your active workspace changed, so no quotes were deleted." />;
  }
  const shown = preview.data;
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>{trigger(clear.isPending)}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{shown ? `Clear saved quotes in ${shown.workspaceName}?` : "Clear saved quotes?"}</AlertDialogTitle>
          <AlertDialogDescription data-testid="text-clear-quotes-summary">
            {preview.isError
              ? "Could not load the quote history. Nothing can be deleted."
              : !shown
                ? "Checking how many quotes are saved…"
                : `This permanently deletes ${shown.quoteCount} saved ${shown.quoteCount === 1 ? "quote" : "quotes"} in ${shown.workspaceName}. Other workspaces are not affected. This cannot be undone.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={!shown || shown.quoteCount === 0 || preview.isFetching || clear.isPending}
            onClick={() => shown && clear.mutate(shown)}
            className="bg-destructive hover:bg-destructive/90 text-destructive-foreground"
            data-testid={confirmTestId}
          >
            Delete quotes
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
