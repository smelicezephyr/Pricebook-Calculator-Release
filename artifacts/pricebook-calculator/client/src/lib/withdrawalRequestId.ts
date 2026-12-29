/**
 * One identifier per deliberate withdrawal, kept until the server gives a definite answer, so that retries,
 * double clicks and a page refresh after a lost response are recognised as the same request.
 */
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const RETRY_WINDOW_MS = 15 * 60 * 1000;
// Answers that prove this request is settled. Anything else (no response, sign-in, server error) may be retried.
const SETTLED = new Set([400, 404, 409]);
const memory = new Map<string, string>();
const fallback: Store = {
  getItem: (k) => memory.get(k) ?? null,
  setItem: (k, v) => void memory.set(k, v),
  removeItem: (k) => void memory.delete(k),
};

function defaultStore(): Store {
  try {
    return window.sessionStorage;
  } catch {
    return fallback;
  }
}

export async function sendWithdrawal<T>(
  intent: { action: "marketing" | "inquiry"; inquiryId: number; reason: string },
  send: (requestId: string) => Promise<T>,
  store: Store = defaultStore(),
  now = Date.now(),
): Promise<T> {
  const key = `pbc-withdrawal:${intent.action}:${intent.inquiryId}:${intent.reason}`;
  let pending: { id: string; at: number } | null = null;
  try {
    pending = JSON.parse(store.getItem(key) ?? "null");
  } catch { /* unreadable: treat as a new request */ }
  if (!pending || now - pending.at > RETRY_WINDOW_MS) pending = { id: crypto.randomUUID(), at: now };
  store.setItem(key, JSON.stringify(pending));
  try {
    const result = await send(pending.id);
    store.removeItem(key);
    return result;
  } catch (error) {
    if (SETTLED.has((error as { status?: number }).status ?? 0)) store.removeItem(key);
    throw error;
  }
}
