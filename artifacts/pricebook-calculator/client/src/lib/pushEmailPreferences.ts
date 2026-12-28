/** Push email preferences always travel with the workspace they were loaded for. */
import { workspaceMutation, WorkspaceContextChangedError } from "./workspaceContext";

export { WorkspaceContextChangedError };
export const PREFERENCES_URL = "/api/notifications/preferences";

export const preferencesQueryKey = (userId: number, workspaceId: number) => [PREFERENCES_URL, userId, workspaceId] as const;

export interface PushEmailPreferences {
  userId: number;
  workspaceId: number;
  workspaceName: string;
  preferences: { category: string; enabled: boolean; accountOptOut: boolean }[];
}

export async function loadPushEmailPreferences(userId: number, workspaceId: number): Promise<PushEmailPreferences> {
  const res = await fetch(PREFERENCES_URL, { credentials: "include" });
  if (!res.ok) throw new Error("Email preferences could not be loaded.");
  const body = (await res.json()) as PushEmailPreferences;
  // A response for another workspace or account must never be cached or shown under this one.
  if (body.userId !== userId || body.workspaceId !== workspaceId) throw new WorkspaceContextChangedError();
  return body;
}

/** `loaded` is what the screen was showing when the switch was used. Never retried. */
export async function savePushEmailPreference(
  loaded: Pick<PushEmailPreferences, "workspaceId">,
  change: { category: string; enabled: boolean },
): Promise<void> {
  await workspaceMutation("PUT", PREFERENCES_URL, loaded.workspaceId, change);
}
