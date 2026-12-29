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
// Per page: identifiers that are finished with but could not yet be retired in storage.
const retired = new WeakMap<Store, Set<string>>();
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

const attempt = (work: () => void) => quietly(() => (work(), true)) === true;

/** Makes a stored identifier unusable: remove it or, if removal fails, overwrite it. False if neither worked. */
function retire(store: Store, key: string): boolean {
  if (attempt(() => store.removeItem(key)) && quietly(() => store.getItem(key)) == null) return true;
  return attempt(() => store.setItem(key, "")) && quietly(() => store.getItem(key)) === "";
}

/**
 * Removes entries from earlier versions and expired ones. Touches nothing else.
 *
 * Earlier versions put the typed reason in the entry's name, so only removal gets rid of it; overwriting the value
 * would not. If the browser refuses removal the text is still there: this is reported, and tried again next time.
 */
export function purgeObsoleteWithdrawalEntries(store: Store = defaultStore(), now = Date.now()) {
  const keys = quietly(() => Array.from({ length: store.length ?? 0 }, (_, i) => store.key!(i))) ?? [];
  for (const key of keys) {
    if (!key?.startsWith(PREFIX)) continue;
    if (key.startsWith(CURRENT)) {
      const entry = read(store, key, now);
      if (!entry || retired.get(store)?.has(entry.id)) retire(store, key);
    } else if (!attempt(() => store.removeItem(key)) || quietly(() => store.getItem(key)) != null) {
      console.warn("An earlier withdrawal entry could not be removed from this tab's storage. It may contain text typed by an administrator.");
    }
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
  // It is taken over only if storage still allows it to be retired later (rewritten, or else removed now):
  // otherwise it may belong to a finished request, and reusing it would swallow a new one.
  let restored = slots.has(slot) ? null : read(store, slot, now);
  if (restored && !attempt(() => store.setItem(slot, JSON.stringify(restored))) &&
    !(attempt(() => store.removeItem(slot)) && quietly(() => store.getItem(slot)) == null)) restored = null;
  const pendingHere = slots.get(slot) ?? new Map<string, Pending>();
  slots.set(slot, pendingHere);
  let pending = pendingHere.get(content);
  if (!pending || now - pending.at > RETRY_WINDOW_MS) pending = restored ?? { id: crypto.randomUUID(), at: now };
  pendingHere.set(content, pending);
  const { id } = pending;
  quietly(() => store.setItem(slot, JSON.stringify(pending)));

  const settle = () => {
    if (pendingHere.get(content)?.id === id) pendingHere.delete(content);
    const finished = retired.get(store) ?? new Set<string>();
    retired.set(store, finished.add(id));
    if (read(store, slot, now)?.id !== id) return;
    const other = [...pendingHere.values()].pop();
    if (!other || !attempt(() => store.setItem(slot, JSON.stringify(other)))) retire(store, slot);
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
