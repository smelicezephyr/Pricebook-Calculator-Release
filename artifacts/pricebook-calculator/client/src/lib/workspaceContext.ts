/** Requests that change data carry the workspace the screen was loaded for. Refusals are never retried. */

/** The active workspace (or account) is not the one on screen. Nothing was changed. */
export class WorkspaceContextChangedError extends Error {
  constructor() { super("workspace_context_changed"); }
}

export async function workspaceMutation<T = unknown>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  loadedWorkspaceId: number,
  body: object,
): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, expectedWorkspaceId: loadedWorkspaceId }),
  });
  const data = await res.json().catch(() => null);
  if (res.ok) return data as T;
  if (data?.code === "workspace_context_changed") throw new WorkspaceContextChangedError();
  throw new Error(data?.message ?? "The change was not saved.");
}
