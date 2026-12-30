export type TaskCreation =
  | { ok: true; task: any }
  /** `unconfirmed`: the task may or may not exist in ServiceTitan. */
  | { ok: false; unconfirmed: boolean; message: string };

const UNCONFIRMED =
  "We couldn't confirm whether the task was created. Check ServiceTitan for its code before doing anything else, and do not submit it again until you have.";

/** Submits a new task. A lost or unreadable answer is never treated as a failed creation. */
export async function requestTaskCreation(url: string, body: unknown, send: typeof fetch = fetch): Promise<TaskCreation> {
  let response: Response;
  let answer: any;
  try {
    response = await send(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    answer = await response.json();
  } catch {
    return { ok: false, unconfirmed: true, message: UNCONFIRMED };
  }
  if (response.ok) return { ok: true, task: answer };
  return {
    ok: false,
    unconfirmed: answer?.code === "creation_outcome_unknown",
    message: answer?.message || "Failed to create task",
  };
}
