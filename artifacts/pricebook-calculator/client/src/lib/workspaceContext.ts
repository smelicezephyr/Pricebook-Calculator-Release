/**
 * One page shows one workspace. It is fixed by the first session the page loads and stated on every request, so
 * the server refuses anything once the session has moved to another workspace. Only a reload moves the page.
 * Refusals are never retried.
 */
export const WORKSPACE_HEADER = "X-Expected-Workspace";

let pageWorkspace: number | null = null;
let changed = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export const pageWorkspaceId = () => pageWorkspace;
export const hasWorkspaceChanged = () => changed;
export function subscribeWorkspaceChange(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** Only when the signed-in account changes, which also discards all cached data and drafts. */
export function resetPageWorkspace() {
  pageWorkspace = null;
  changed = false;
  notify();
}
export function markWorkspaceChanged() {
  if (pageWorkspace === null || changed) return;
  changed = true;
  notify();
}
/** Returns false if the session is no longer on the page's workspace; its data must then be discarded. */
export function observeSessionWorkspace(workspaceId: number | null): boolean {
  if (pageWorkspace === null) {
    pageWorkspace = workspaceId;
    return true;
  }
  if (workspaceId === pageWorkspace) return true;
  markWorkspaceChanged();
  return false;
}

/** Adds the page's workspace to this application's API requests and notices refusals. */
export function withWorkspaceContext(send: typeof fetch, origin = ""): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : "";
    const path = origin && url.startsWith(`${origin}/`) ? url.slice(origin.length) : url;
    const ours = path.startsWith("/") && !path.startsWith("//") && /\/api\//.test(path) && !path.includes("/__clerk");
    if (!ours) return send(input, init);
    const headers = new Headers(init?.headers);
    if (pageWorkspace !== null) headers.set(WORKSPACE_HEADER, String(pageWorkspace));
    const response = await send(input, { ...init, headers });
    if (response.status === 409 || response.status === 403) {
      const code = await response.clone().json().then((body) => body?.code, () => undefined);
      if (code === "workspace_context_changed" || code === "workspace_access_changed") markWorkspaceChanged();
    }
    return response;
  };
}
export function installWorkspaceContext() {
  window.fetch = withWorkspaceContext(window.fetch.bind(window), window.location.origin);
}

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
