import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  loadPushEmailPreferences, preferencesQueryKey, savePushEmailPreference,
  WorkspaceContextChangedError, type PushEmailPreferences as Loaded,
} from "@/lib/pushEmailPreferences";

const CHOICES = [
  { category: "bulk_repricing_completed", label: "Completed" },
  { category: "bulk_repricing_failed", label: "Completed with errors" },
];

export default function PushEmailPreferences({ userId, workspaceId }: { userId: number; workspaceId: number }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const queryKey = preferencesQueryKey(userId, workspaceId);
  // Set once a save was refused. Only a reload, which re-reads the whole session, clears it.
  const [refused, setRefused] = useState(false);
  const preferences = useQuery({
    queryKey,
    queryFn: () => loadPushEmailPreferences(userId, workspaceId),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  const save = useMutation({
    mutationFn: ({ loaded, ...change }: { loaded: Loaded; category: string; enabled: boolean }) =>
      savePushEmailPreference(loaded, change),
    onSuccess: () => toast({ title: "Email preference saved" }),
    onError: (error) => {
      if (error instanceof WorkspaceContextChangedError) setRefused(true);
      else toast({ title: "Failed to update preference", variant: "destructive" });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  if (refused || preferences.error instanceof WorkspaceContextChangedError) {
    return (
      <div role="alert" className="mt-3 rounded-lg border border-destructive/40 p-3 text-sm space-y-2" data-testid="workspace-context-changed">
        <p>
          {refused
            ? "Your active workspace changed, so this preference was not saved."
            : "Your active workspace changed. Email preferences are paused here."}{" "}
          Reload to continue.
        </p>
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>Reload page</Button>
      </div>
    );
  }
  if (preferences.isError) return <p className="text-xs text-destructive mt-2">Email preferences could not be loaded.</p>;
  const loaded = preferences.data;
  if (!loaded) return null;

  return (
    <div className="mt-3 space-y-2" data-testid="email-notifications-toggle">
      <p className="text-sm font-medium flex items-center gap-2">
        <Bell size={14} aria-hidden="true" /> Email me about pushes in {loaded.workspaceName}
      </p>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {CHOICES.map(({ category, label }) => {
          const current = loaded.preferences.find((p) => p.category === category);
          return (
            <div key={category} className="flex items-center gap-2">
              <Switch
                id={category}
                checked={!!current?.enabled}
                disabled={save.isPending || !!current?.accountOptOut}
                onCheckedChange={(enabled) => save.mutate({ loaded, category, enabled })}
                data-testid={`switch-${category}`}
              />
              <Label htmlFor={category} className="text-sm select-none cursor-pointer">{label}</Label>
              {current?.accountOptOut && <span className="text-xs text-muted-foreground">(off by an earlier account-wide opt-out)</span>}
            </div>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">Sent only when email delivery is turned on. Each workspace has its own choice.</p>
    </div>
  );
}
