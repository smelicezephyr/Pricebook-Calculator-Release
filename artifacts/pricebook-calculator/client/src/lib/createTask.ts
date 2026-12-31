export type TaskCreation =
  | { ok: true; task: any }
  /** `unconfirmed`: the task may or may not exist in ServiceTitan. */
  | { ok: false; unconfirmed: boolean; message: string };

export type ImageResult = { outcome: "none" | "attached" | "not_attached" | "unknown"; message?: string };

const UNCONFIRMED =
  "We couldn't confirm whether the task was created. Check ServiceTitan for its code before doing anything else, and do not submit it again until you have.";

// Refusals this application makes before a request reaches its handler (sign-in, workspace, subscription).
const REFUSED_BEFORE_DISPATCH = [400, 401, 402, 403, 404, 409, 413];

async function post(url: string, body: unknown, send: typeof fetch) {
  try {
    const response = await send(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const answer = await response.json();
    return answer && typeof answer === "object" ? { status: response.status, ok: response.ok, answer: answer as any } : null;
  } catch {
    return null;
  }
}

/** Submits a new task. Only an explicit answer from the server counts as created or as not created. */
export async function requestTaskCreation(url: string, body: unknown, send: typeof fetch = fetch): Promise<TaskCreation> {
  const result = await post(url, body, send);
  if (result) {
    const { status, ok, answer } = result;
    // The same identity rule the server applies.
    if (ok && answer.outcome === "created" && Number.isSafeInteger(answer.id) && answer.id > 0) return { ok: true, task: answer };
    const rejected = !ok && answer.id === undefined && (answer.outcome === "not_created"
      || (answer.outcome === undefined && REFUSED_BEFORE_DISPATCH.includes(status)));
    if (rejected) return { ok: false, unconfirmed: false, message: answer.message || "The task was not created." };
    if (answer.outcome === "unknown" && answer.message) return { ok: false, unconfirmed: true, message: answer.message };
  }
  return { ok: false, unconfirmed: true, message: UNCONFIRMED };
}

/** Uploads the image of a task just created. */
export async function requestImageUpload(url: string, body: unknown, send: typeof fetch = fetch): Promise<ImageResult> {
  const result = await post(url, body, send);
  if (result) {
    const { status, ok, answer } = result;
    if (ok && answer.outcome === "attached") return { outcome: "attached" };
    if (!ok && (answer.outcome === "not_attached" || (answer.outcome === undefined && REFUSED_BEFORE_DISPATCH.includes(status)))) {
      return { outcome: "not_attached", message: answer.message };
    }
  }
  return { outcome: "unknown" };
}

/** One message for everything that happened to a confirmed creation, so no part can replace another. */
export function describeCreation({ label, name, price, historyRecorded, image }:
  { label: string; name: string; price: number; historyRecorded: boolean; image: ImageResult }) {
  const problems: string[] = [];
  if (image.outcome === "not_attached") problems.push("The image was not attached. Add it in ServiceTitan.");
  if (image.outcome === "unknown") problems.push("The image could not be confirmed. Check the task in ServiceTitan.");
  if (!historyRecorded) problems.push("It was not saved to Push History. Only that local entry is missing.");
  const warning = problems.length > 0;
  return {
    warning,
    title: warning ? `${label} created in ServiceTitan, with problems` : "Success",
    description: [
      `${label} "${name}" was created in ServiceTitan at $${price.toFixed(2)}.`,
      ...problems,
      ...(warning ? ["Do not create it again."] : []),
    ].join(" "),
  };
}
