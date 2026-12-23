/** Test helper: performs the owner reconciliation steps and returns a Marketing-Safe export body. */
import assert from "node:assert/strict";

export async function marketingExportBody(base: string, headers: Record<string, string>, extra: object = {}) {
  const post = (path: string, body: unknown) =>
    fetch(`${base}/api/platform-admin/marketing-recovery/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const downloaded = await post("manifest", {});
  assert.equal(downloaded.status, 200);
  const manifest = await downloaded.json();
  const approved = await post("reconcile", { manifest, reason: "Synthetic reconciliation", confirmReconciliation: true });
  assert.equal(approved.status, 200);
  return JSON.stringify({ exportProfile: "marketing", ...extra, recoveryManifest: manifest });
}
