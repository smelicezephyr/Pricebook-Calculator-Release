/**
 * One identifier per deliberate withdrawal, kept until the server gives a definite answer, so that retries,
 * double clicks and a page refresh after a lost response are recognised as the same request.
 *
 * Browser storage holds only an opaque identifier and a time, filed under internal reference numbers. What was
 * typed stays in page memory. After a refresh the server compares a reused identifier with what it first processed.
 */
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem"> & Partial<Pick<Storage, "key" | "length">>;
type Pending = { id: string; at: number };

export interface WithdrawalIntent {
  action: "marketing" | "inquiry";
  environment: string;
  /** The signed-in administrator's internal reference. */
  actorId: number | null;
  inquiryId: number;
  reason: string;
  expectedEmail?: string;
  verificationMethod?: string;
  effectiveAt?: string;
}

const PREFIX = "pbc-withdrawal:";
const CURRENT = `${PREFIX}v2:`;
const RETRY_WINDOW_MS = 15 * 60 * 1000;
// Answers that prove the server did not leave this identifier open. Anything else (no response, sign-in, server
// error, invalid input) says nothing about an earlier attempt, so the identifier is kept.
const SETTLED = new Set([404, 409]);

// Per page: for each slot, the unanswered requests by their exact content.
const memory = new WeakMap<Store, Map<string, Map<string, Pending>>>();
const noStore: Store = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

function defaultStore(): Store {
  try {
    return window.sessionStorage ?? noStore;
  } catch {
    return noStore;
  }
}

/** Every storage call may throw (blocked, full, broken). None of that may stop a withdrawal. */
function quietly<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

function read(store: Store, key: string, now: number): Pending | null {
  const value = quietly(() => JSON.parse(store.getItem(key) ?? "null") as Pending | null);
  return value && typeof value.id === "string" && typeof value.at === "number" && now - value.at <= RETRY_WINDOW_MS
    ? { id: value.id, at: value.at } : null;
}

/** Removes entries from earlier versions (which held typed text) and expired ones. Touches nothing else. */
export function purgeObsoleteWithdrawalEntries(store: Store = defaultStore(), now = Date.now()) {
  const keys = quietly(() => Array.from({ length: store.length ?? 0 }, (_, i) => store.key!(i))) ?? [];
  for (const key of keys) {
    if (!key?.startsWith(PREFIX) || (key.startsWith(CURRENT) && read(store, key, now))) continue;
    quietly(() => store.removeItem(key));
    // If it cannot be removed, try to overwrite it so no old text stays behind.
    if (quietly(() => store.getItem(key)) != null) quietly(() => store.setItem(key, ""));
  }
}

export async function sendWithdrawal<T>(
  intent: WithdrawalIntent,
  send: (requestId: string) => Promise<T>,
  store: Store = defaultStore(),
  now = Date.now(),
): Promise<T> {
  purgeObsoleteWithdrawalEntries(store, now);
  const slot = `${CURRENT}${intent.environment}:${intent.actorId ?? "unknown"}:${intent.action}:${intent.inquiryId}`;
  const content = JSON.stringify([intent.reason, intent.expectedEmail, intent.verificationMethod, intent.effectiveAt]);
  const slots = memory.get(store) ?? new Map<string, Map<string, Pending>>();
  memory.set(store, slots);
  // A slot not yet seen by this page may hold the identifier of a request made before a refresh.
  const restored = slots.has(slot) ? null : read(store, slot, now);
  const pendingHere = slots.get(slot) ?? new Map<string, Pending>();
  slots.set(slot, pendingHere);
  let pending = pendingHere.get(content);
  if (!pending || now - pending.at > RETRY_WINDOW_MS) pending = restored ?? { id: crypto.randomUUID(), at: now };
  pendingHere.set(content, pending);
  const { id } = pending;
  quietly(() => store.setItem(slot, JSON.stringify(pending)));

  const settle = () => {
    if (pendingHere.get(content)?.id === id) pendingHere.delete(content);
    if (read(store, slot, now)?.id !== id) return;
    const other = [...pendingHere.values()].pop();
    quietly(() => (other ? store.setItem(slot, JSON.stringify(other)) : store.removeItem(slot)));
  };
  try {
    const result = await send(id);
    settle();
    return result;
  } catch (error) {
    if (SETTLED.has((error as { status?: number }).status ?? 0)) settle();
    throw error;
  }
}
