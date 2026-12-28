import { useSyncExternalStore } from "react";
import { useLocation } from "wouter";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import WorkspaceChangedNotice from "@/components/WorkspaceChangedNotice";
import { hasWorkspaceChanged, subscribeWorkspaceChange } from "@/lib/workspaceContext";

/** Blocks the whole page once the session has moved to another workspace. The page stays behind it, unchanged. */
export default function WorkspaceChangeGate() {
  const changed = useSyncExternalStore(subscribeWorkspaceChange, hasWorkspaceChanged);
  const [location] = useLocation();
  // Accepting an invitation changes workspace on purpose; platform administration is not workspace-bound.
  const exempt = location === "/accept-invitation" || location.startsWith("/platform-admin");
  return (
    <AlertDialog open={changed && !exempt}>
      <AlertDialogContent data-testid="workspace-change-gate">
        <AlertDialogHeader>
          <AlertDialogTitle>Your workspace changed</AlertDialogTitle>
          <AlertDialogDescription>
            This page was loaded for a different workspace, or your access to it changed. Anything you have not saved will be lost when you reload.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <WorkspaceChangedNotice message="Nothing more can be saved from this page." />
      </AlertDialogContent>
    </AlertDialog>
  );
}
