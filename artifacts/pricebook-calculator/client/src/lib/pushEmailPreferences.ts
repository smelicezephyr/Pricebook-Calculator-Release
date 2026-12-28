/** Push email preferences always travel with the workspace they were loaded for. */
export const PREFERENCES_URL = "/api/notifications/preferences";

export const preferencesQueryKey = (userId: number, workspaceId: number) => [PREFERENCES_URL, userId, workspaceId] as const;

export interface PushEmailPreferences {
  userId: number;
  workspaceId: number;
  workspaceName: string;
  preferences: { category: string; enabled: boolean; accountOptOut: boolean }[];
}

/** The signed-in account or active workspace is not the one on screen. Nothing was saved. */
export class WorkspaceContextChangedError extends Error {
  constructor() { super("workspace_context_changed"); }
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
  const res = await fetch(PREFERENCES_URL, {
    method: "PUT",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...change, expectedWorkspaceId: loaded.workspaceId }),
  });
  if (res.ok) return;
  const body = await res.json().catch(() => null);
  if (body?.code === "workspace_context_changed") throw new WorkspaceContextChangedError();
  throw new Error(body?.message ?? "The preference was not saved.");
}
