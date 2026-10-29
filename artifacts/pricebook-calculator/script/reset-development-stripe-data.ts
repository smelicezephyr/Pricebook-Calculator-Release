/**
 * Offline development-only reset. Dry run unless explicitly confirmed:
 * pnpm --filter @workspace/pricebook-calculator exec tsx \
 *   script/reset-development-stripe-data.ts --confirm-development-reset
 *
 * Uses the sync library's supported local cleanup API, not Stripe API calls.
 * The billing implementation and non-billing application records are preserved.
 */
import Stripe from "stripe";
import { StripeSync } from "stripe-replit-sync";
import { ReplitConnectors } from "@replit/connectors-sdk";

class ResetSafetyError extends Error {}
function requireSafe(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ResetSafetyError(message);
}

async function main() {
  requireSafe(
    process.env.NODE_ENV !== "production" &&
      process.env.REPLIT_DEPLOYMENT !== "1" &&
      process.env.REPLIT_DEPLOYMENT !== "true",
    "Refusing to reset data in a production process.",
  );
  requireSafe(process.env.DATABASE_URL, "Development database is unavailable.");
  const connectors = new ReplitConnectors();
  const disconnected = async () => {
    const connections = await connectors.listConnections({ connector_names: "stripe" });
    requireSafe(connections.length === 0, "Disconnect Stripe before resetting local data.");
  };
  await disconnected();

  // A noncredential transport label satisfies the library constructor.
  // No credentials are loaded, and any accidental provider request is rejected.
  const sync = new StripeSync({
    stripeSecretKey: "offline-local-reset-only",
    poolConfig: { connectionString: process.env.DATABASE_URL, max: 1 },
    logger: { info() {}, warn() {}, error() {} },
  });
  sync.stripe = new Stripe("offline-local-reset-only", {
    httpClient: Stripe.createFetchHttpClient(async () => {
      throw new ResetSafetyError("Network access is disabled during the reset.");
    }),
    maxNetworkRetries: 0,
  });
  const client = await sync.postgresClient.pool.connect();
  const originalQuery = sync.postgresClient.query.bind(sync.postgresClient);
  // Keep library cleanup and application cleanup on one dedicated transaction.
  sync.postgresClient.query = (text, params) => client.query(text, params);
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    const { rows: tables } = await client.query<{
      table_schema: string;
      table_name: string;
    }>(`SELECT table_schema,table_name FROM information_schema.tables
        WHERE table_type='BASE TABLE' AND table_schema IN ('public','stripe')
        ORDER BY table_schema,table_name`);
    const identifier = (value: string) => {
      requireSafe(/^[a-z_][a-z0-9_]*$/.test(value), "Unexpected database identifier.");
      return `"${value}"`;
    };
    const qualified = (schema: string, table: string) =>
      `${identifier(schema)}.${identifier(table)}`;
    const stripeTables = tables.filter(t => t.table_schema === "stripe" && t.table_name !== "_migrations");
    const billingTables = tables.filter(t => t.table_schema === "public" && t.table_name.startsWith("billing_"));
    const preservedTables = tables.filter(t => t.table_schema === "public" && !t.table_name.startsWith("billing_"));
    const locks = [...stripeTables, ...billingTables].map(t => qualified(t.table_schema, t.table_name));
    requireSafe(locks.length > 0, "Billing schema was not found.");
    await client.query(`LOCK TABLE ${locks.join(",")} IN ACCESS EXCLUSIVE MODE`);
    const countRows = async (schema: string, table: string) => {
      const { rows } = await client.query<{ count: string }>(`SELECT count(*) FROM ${qualified(schema, table)}`);
      return Number(rows[0].count);
    };
    const beforePreserved: Record<string, number> = {};
    for (const t of preservedTables) beforePreserved[t.table_name] = await countRows("public", t.table_name);
    const { rows: liveColumns } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema='stripe' AND column_name='livemode'`,
    );
    for (const { table_name } of liveColumns) {
      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*) FROM ${qualified("stripe", table_name)} WHERE livemode IS TRUE`,
      );
      requireSafe(Number(rows[0].count) === 0, "Live-mode cached records found; manual review required.");
    }
    const { rows: launch } = await client.query(
      `SELECT public_registration_open,customer_checkout_enabled,live_billing_enabled,
       production_enforcement_enabled FROM public.billing_launch_state WHERE id=1`,
    );
    requireSafe(launch.length === 1 && Object.values(launch[0]).every(v => v === false),
      "All launch and billing activation switches must be closed before resetting.");
    const { rows: modes } = await client.query<{ count: string }>(
      "SELECT count(*) FROM public.billing_workspace_subscriptions WHERE stripe_mode <> 'test'",
    );
    requireSafe(Number(modes[0].count) === 0, "Non-test subscription references found.");
    const { rows: accounts } = await client.query<{ id: string }>("SELECT id FROM stripe.accounts");
    const covered: Record<string, number> = { accounts: accounts.length };
    for (const account of accounts) {
      const preview = await sync.dangerouslyDeleteSyncedAccountData(account.id, { dryRun: true });
      for (const [table, count] of Object.entries(preview.deletedRecordCounts)) {
        covered[table] = (covered[table] ?? 0) + count;
      }
    }
    const beforeStripe: Record<string, number> = {};
    for (const t of stripeTables) {
      const count = await countRows("stripe", t.table_name);
      beforeStripe[t.table_name] = count;
      requireSafe(count === (covered[t.table_name] ?? 0),
        "Cached Stripe records exist outside the library account-reset coverage; no data changed.");
    }
    const beforeBilling: Record<string, number> = {};
    for (const t of billingTables) beforeBilling[t.table_name] = await countRows("public", t.table_name);
    console.log(JSON.stringify({ dryRun: !process.argv.includes("--confirm-development-reset"),
      cachedStripeRows: beforeStripe, billingRows: beforeBilling,
      preservedApplicationRows: beforePreserved }));
    if (!process.argv.includes("--confirm-development-reset")) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return;
    }
    await disconnected();
    for (const account of accounts) {
      await sync.dangerouslyDeleteSyncedAccountData(account.id, { useTransaction: false });
    }
    const clearTables = [
      "billing_checkout_intents", "billing_operations", "billing_provider_events",
      "billing_reconciliation", "billing_stripe_prices", "billing_webhook_failures",
      "billing_audit_logs",
    ];
    for (const table of clearTables) {
      await client.query(`DELETE FROM ${qualified("public", table)}`);
    }
    await client.query(`UPDATE public.billing_workspace_subscriptions SET
      plan_id=NULL,status='none',stripe_customer_id=NULL,stripe_subscription_id=NULL,
      stripe_mode='test',billing_interval=NULL,price_version_id=NULL,agreement_id=NULL,
      contracted_pricing=NULL,additional_seats=0,additional_tenants=0,
      current_period_start=NULL,current_period_end=NULL,paid_through=NULL,
      stripe_verified_at=NULL,cancel_at_period_end=false,updated_at=now()`);
    await client.query("DELETE FROM public.billing_pricing_agreements");
    await client.query("DELETE FROM public.billing_price_versions");
    await client.query("UPDATE public.billing_plans SET available=false");
    await client.query(`INSERT INTO public.billing_audit_logs(action,reason,"before","after")
      VALUES($1,$2,$3,$4)`, [
      "development.stripe_data_reset",
      "User authorized a fresh local development Stripe reset; preserve billing code and application data.",
      JSON.stringify({ stripe: beforeStripe, billing: beforeBilling }),
      JSON.stringify({ stripeConnected: false, subscriptions: "none", launchSwitches: "closed" }),
    ]);
    for (const t of stripeTables) {
      requireSafe(await countRows("stripe", t.table_name) === 0, "Stripe cache reset did not complete.");
    }
    for (const table of [...clearTables.filter(t => t !== "billing_audit_logs"),
      "billing_pricing_agreements", "billing_price_versions"]) {
      requireSafe(await countRows("public", table) === 0, "Test billing reset did not complete.");
    }
    for (const t of preservedTables) {
      requireSafe(await countRows("public", t.table_name) === beforePreserved[t.table_name],
        "Application record count changed; rolling back.");
    }
    requireSafe(await countRows("public", "billing_workspace_subscriptions") === beforeBilling.billing_workspace_subscriptions,
      "Workspace subscription placeholders must be preserved.");
    await client.query("COMMIT");
    inTransaction = false;
    console.log("Development Stripe reset committed. Billing code and non-billing application records preserved.");
  } finally {
    if (inTransaction) await client.query("ROLLBACK");
    sync.postgresClient.query = originalQuery;
    client.release();
    await sync.postgresClient.pool.end();
  }
}

main().catch(error => {
  console.error(error instanceof ResetSafetyError ? error.message : "Reset failed; uncommitted changes were rolled back.");
  process.exitCode = 1;
});
