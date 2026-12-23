/**
 * Production Marketing-Safe export hard lock (Phase 6G.12F.5M).
 * Removing it requires a separately reviewed code change, after independent consent recovery
 * protection is implemented and approved. No setting, database value or request can lift it.
 */
export const MARKETING_EXPORT_LOCK = {
  code: "production_marketing_export_locked",
  message: "Marketing exports are unavailable until independent consent recovery protection has been implemented and approved.",
} as const;

export function isMarketingExportLocked(environment: string): boolean {
  // script/build.ts replaces process.env.NODE_ENV in the published server, so this is a constant there.
  // Do not read it indirectly (for example through an `env` argument), which would defeat that.
  return process.env.NODE_ENV === "production" || environment === "production";
}
