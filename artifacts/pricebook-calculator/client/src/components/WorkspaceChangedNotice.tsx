import { Button } from "@/components/ui/button";

/** Stays until the page is reloaded, which re-reads the whole session. */
export default function WorkspaceChangedNotice({ message }: { message: string }) {
  return (
    <div role="alert" className="mt-3 rounded-lg border border-destructive/40 p-3 text-sm space-y-2" data-testid="workspace-context-changed">
      <p>{message} Reload to continue.</p>
      <Button size="sm" variant="outline" onClick={() => window.location.reload()}>Reload page</Button>
    </div>
  );
}
