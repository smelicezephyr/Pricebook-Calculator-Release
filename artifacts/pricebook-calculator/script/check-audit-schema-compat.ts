import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Pool } from "pg";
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

export async function verifyDatabaseAuditSchemaCompatibility(databaseUrl: string): Promise<{
  ok: boolean;
  databaseName: string;
  archivedColumns: number;
  setNullFks: number;
  enabledTriggers: number;
  errors: string[];
}> {
  const dbPool = new Pool({ connectionString: databaseUrl });
  try {
    const { rows: [r] } = await dbPool.query(`
      SELECT
        current_database() AS db_name,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema = 'public'
            AND ((table_name = 'platform_audit_logs' AND column_name IN ('archived_actor_user_id','archived_actor_hash','archived_target_user_id','archived_target_hash','archived_workspace_id','archived_workspace_name'))
              OR (table_name = 'billing_audit_logs' AND column_name IN ('archived_actor_user_id','archived_actor_hash','archived_workspace_id','archived_workspace_name')))) AS archived_cols,
        (SELECT count(*)::int FROM information_schema.referential_constraints
          WHERE constraint_schema = 'public' AND delete_rule = 'SET NULL'
            AND constraint_name IN (
              'platform_audit_logs_actor_user_id_users_id_fk',
              'platform_audit_logs_target_user_id_users_id_fk',
              'platform_audit_logs_workspace_id_workspaces_id_fk',
              'billing_audit_logs_actor_user_id_users_id_fk'
            )) AS set_null_fks,
        (SELECT count(*)::int FROM pg_trigger
          WHERE tgname IN ('trg_platform_audit_logs_immutable', 'trg_billing_audit_logs_immutable')
            AND tgenabled = 'O') AS enabled_triggers
    `);
    const errors: string[] = [];
    if (Number(r.archived_cols) !== 10) errors.push(`Expected 10 archived_* columns, found ${r.archived_cols}`);
    if (Number(r.set_null_fks) !== 4) errors.push(`Expected 4 ON DELETE SET NULL FKs, found ${r.set_null_fks}`);
    if (Number(r.enabled_triggers) !== 2) errors.push(`Expected 2 enabled immutability triggers, found ${r.enabled_triggers}`);
    return {
      ok: errors.length === 0,
      databaseName: String(r.db_name),
      archivedColumns: Number(r.archived_cols),
      setNullFks: Number(r.set_null_fks),
      enabledTriggers: Number(r.enabled_triggers),
      errors,
    };
  } finally {
    await dbPool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = verifyDrizzleAuditSchemaCompatibility();
  if (!result.ok) {
    console.error("AUDIT SCHEMA COMPATIBILITY CHECK FAILED:");
    for (const e of result.errors) console.error(" -", e);
    process.exit(1);
  }
  console.log("AUDIT_SCHEMA_COMPATIBILITY_OK=true", JSON.stringify({ migration0012Sha256: result.migration0012Sha256 }));

  if (process.argv.includes("--db")) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      console.error("DATABASE_URL is required for --db check");
      process.exit(1);
    }
    const dbRes = await verifyDatabaseAuditSchemaCompatibility(url);
    if (!dbRes.ok) {
      console.error("DATABASE AUDIT SCHEMA CHECK FAILED:", JSON.stringify(dbRes));
      process.exit(1);
    }
    console.log("DATABASE_AUDIT_SCHEMA_OK=true", JSON.stringify(dbRes));
  }
}
