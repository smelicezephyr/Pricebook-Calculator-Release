const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
export const appBase = BASE;

async function parse<T>(response: Response, fallback: string): Promise<T> {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data && (data.message || data.error)) || fallback);
  return data as T;
}

export async function workspaceGet<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { credentials: "include" });
  return parse<T>(r, "Request failed.");
}

/** Mutations use the existing CSRF token endpoint shared with customerBillingRequest. */
export async function workspaceSend<T>(method: "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
  const csrfPath=path==="/api/invitations/accept"?"/api/invitations/csrf":"/api/billing/csrf";
  const csrfRes = await fetch(`${BASE}${csrfPath}`, { credentials: "include" });
  const csrf = await parse<{ token: string }>(csrfRes, "Could not verify this request.");
  const r = await fetch(`${BASE}${path}`, {
    method,
    credentials: "include",
    headers: { "Content-Type": "application/json", "X-Platform-CSRF": csrf.token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return parse<T>(r, "Request failed.");
}

/** Plain same-origin POST without CSRF (used before sign-in to bind the invite to the server session). */
export async function publicPost<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST", credentials: "include",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return parse<T>(r, "Request failed.");
}
