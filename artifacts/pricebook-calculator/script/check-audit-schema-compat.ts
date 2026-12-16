import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { getTableConfig } from "drizzle-orm/pg-core";
import { platformAuditLogs } from "../shared/schema";
import { billingAuditLogs } from "../shared/billingSchema";

export const EXPECTED_MIGRATION_0012_SHA256 =
  "f204a7b7e29664ca2ff5064252bc5790400375c5298b4e582d61d0ea784cd96c";

export const EXPECTED_PLATFORM_ARCHIVED_COLS = [
  "archived_actor_user_id",
  "archived_actor_hash",
  "archived_target_user_id",
  "archived_target_hash",
  "archived_workspace_id",
  "archived_workspace_name",
] as const;

export const EXPECTED_BILLING_ARCHIVED_COLS = [
  "archived_actor_user_id",
  "archived_actor_hash",
  "archived_workspace_id",
  "archived_workspace_name",
] as const;

/**
 * Pre-publication schema compatibility check ensuring authoritative Drizzle declarations
 * for protected audit tables match migration 0012 (all 10 archived_* columns + all 4
 * ON DELETE SET NULL foreign keys) so Replit Managed Migrations cannot regress them.
 */
export function verifyDrizzleAuditSchemaCompatibility(): {
  ok: boolean;
  errors: string[];
  migration0012Sha256: string;
} {
  const errors: string[] = [];

  const migPath = path.resolve(
    import.meta.dirname,
    "../migrations/0012_phase6g7b_audit_attribution_preservation.sql",
  );
  const migSql = fs.readFileSync(migPath, "utf8");
  const migration0012Sha256 = createHash("sha256").update(migSql, "utf8").digest("hex");
  if (migration0012Sha256 !== EXPECTED_MIGRATION_0012_SHA256) {
    errors.push(`Migration 0012 SHA-256 mismatch: ${migration0012Sha256}`);
  }

  const platCfg = getTableConfig(platformAuditLogs);
  const platCols = new Set(platCfg.columns.map((c) => c.name));
  for (const col of EXPECTED_PLATFORM_ARCHIVED_COLS) {
    if (!platCols.has(col)) errors.push(`platformAuditLogs missing column: ${col}`);
  }
  const platFkByCol = new Map(
    platCfg.foreignKeys.map((fk) => [fk.reference().columns[0]?.name, fk.onDelete]),
  );
  for (const col of ["actor_user_id", "target_user_id", "workspace_id"]) {
    if (platFkByCol.get(col) !== "set null") {
      errors.push(`platformAuditLogs.${col} FK onDelete must be 'set null' (got ${String(platFkByCol.get(col))})`);
    }
  }

  const billCfg = getTableConfig(billingAuditLogs);
  const billCols = new Set(billCfg.columns.map((c) => c.name));
  for (const col of EXPECTED_BILLING_ARCHIVED_COLS) {
    if (!billCols.has(col)) errors.push(`billingAuditLogs missing column: ${col}`);
  }
  const billFkByCol = new Map(
    billCfg.foreignKeys.map((fk) => [fk.reference().columns[0]?.name, fk.onDelete]),
  );
  for (const col of ["actor_user_id", "workspace_id"]) {
    if (billFkByCol.get(col) !== "set null") {
      errors.push(`billingAuditLogs.${col} FK onDelete must be 'set null' (got ${String(billFkByCol.get(col))})`);
    }
  }

  return { ok: errors.length === 0, errors, migration0012Sha256 };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = verifyDrizzleAuditSchemaCompatibility();
  if (!result.ok) {
    console.error("AUDIT SCHEMA COMPATIBILITY CHECK FAILED:");
    for (const e of result.errors) console.error(" -", e);
    process.exit(1);
  }
  console.log("AUDIT_SCHEMA_COMPATIBILITY_OK=true", JSON.stringify({ migration0012Sha256: result.migration0012Sha256 }));
}
