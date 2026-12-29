import { randomUUID } from "node:crypto";
/** Test helper: creates a recovery file as the owner and returns a Marketing-Safe export body. */
import assert from "node:assert/strict";

export async function marketingExportBody(base: string, headers: Record<string, string>, extra: object = {}) {
  const created = await fetch(`${base}/api/platform-admin/marketing-recovery/manifest`, {
    method: "POST", headers, body: JSON.stringify({ startNewHistory: true, reason: "Synthetic first file" }),
  });
  assert.equal(created.status, 200);
  return JSON.stringify({
    exportProfile: "marketing", ...extra, recoveryManifest: await created.json(), confirmNewestRecoveryFile: true,
  });
}

/** What a current screen sends with a withdrawal: a fresh request identifier unless the test chooses one. */
export const currentClient = <T extends object>(body: T) => ({ requestId: randomUUID(), ...body });
