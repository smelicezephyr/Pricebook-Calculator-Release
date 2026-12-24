import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  APPROVED_TEST_DB_HOSTNAME,
  APPROVED_TEST_DB_PORT,
  DISPOSABLE_DB_MARKER_SCHEMA,
  DISPOSABLE_DB_MARKER_TABLE,
  DISPOSABLE_DB_MARKER_VERSION,
  buildIsolatedTestEnv,
  formatDisposableDbComment,
  formatDisposableDbName,
  formatDisposableRoleName,
  validateDisposableCleanupTarget,
  validateDisposableTestDatabaseConfig,
  validateProvisionerAdminConfig,
  verifyDisposableDatabaseIdentity,
} from "../server/testDbGuard";

const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, "..");
const SERVER_DIR = path.join(APP_ROOT, "server");
const MIGRATIONS_DIR = path.join(APP_ROOT, "migrations");

interface SuiteResult {
  file: string;
  dbName: string;
  exitCode: number;
  durationMs: number;
  passed: number;
  failed: number;
  skipped: number;
  output: string;
}

function parseArgs(argv: string[]) {
  let concurrency = 4;
  let suiteFilter: string | null = null;
  let safetyOnly = false;
  let jsonOut = false;

  for (const arg of argv) {
    if (arg.startsWith("--concurrency=")) {
      const n = Number(arg.split("=")[1]);
      if (!Number.isInteger(n) || n < 1 || n > 8) {
        throw new Error(`Invalid --concurrency value '${arg}'. Expected integer 1..8.`);
      }
      concurrency = n;
    } else if (arg.startsWith("--suite=")) {
      suiteFilter = arg.slice("--suite=".length).trim();
    } else if (arg === "--safety-only") {
      safetyOnly = true;
    } else if (arg === "--json") {
      jsonOut = true;
    }
  }
  return { concurrency, suiteFilter, safetyOnly, jsonOut };
}

function buildAdminPostgresUrl(adminDatabaseUrl: string): string {
  const u = new URL(adminDatabaseUrl);
  u.pathname = "/postgres";
  return u.toString();
}

function buildDisposableDatabaseUrl(params: {
  roleName: string;
  rolePassword: string;
  dbName: string;
}): string {
  const user = encodeURIComponent(params.roleName);
  const pass = encodeURIComponent(params.rolePassword);
  return `postgresql://${user}:${pass}@${APPROVED_TEST_DB_HOSTNAME}:${APPROVED_TEST_DB_PORT}/${params.dbName}?sslmode=disable`;
}

function runSubprocess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];
    child.stdout?.on("data", (d) => chunks.push(String(d)));
    child.stderr?.on("data", (d) => chunks.push(String(d)));
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, output: chunks.join("") });
    });
    child.on("error", (err) => {
      resolve({ exitCode: 1, output: chunks.join("") + `\n${err.message}` });
    });
  });
}

function parseNodeTestSummary(output: string): { passed: number; failed: number; skipped: number } {
  const passMatch = output.match(/ℹ pass (\d+)/);
  const failMatch = output.match(/ℹ fail (\d+)/);
  const skipMatch = output.match(/ℹ skipped (\d+)/);
  return {
    passed: passMatch ? Number(passMatch[1]) : 0,
    failed: failMatch ? Number(failMatch[1]) : 0,
    skipped: skipMatch ? Number(skipMatch[1]) : 0,
  };
}

function discoverTestSuites(params: { safetyOnly: boolean; suiteFilter: string | null }): string[] {
  const all = fs
    .readdirSync(SERVER_DIR)
    .filter((f) => f.endsWith(".test.ts"))
    .sort();
  if (params.safetyOnly) {
    return all.filter((f) => f === "test-db-isolation.test.ts");
  }
  if (params.suiteFilter) {
    return all.filter((f) => f.includes(params.suiteFilter!));
  }
  return all;
}

async function quoteIdentSafe(ident: string): Promise<string> {
  if (!/^[a-z0-9_]+$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier rejected: '${ident}'`);
  }
  return `"${ident}"`;
}

async function writeMarkerTable(client: pg.Client, params: { runId: string; dbName: string; roleName: string }) {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${DISPOSABLE_DB_MARKER_SCHEMA}`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${DISPOSABLE_DB_MARKER_TABLE} (
      run_id text NOT NULL,
      db_name text NOT NULL,
      role_name text NOT NULL,
      marker_version text NOT NULL,
      created_at timestamp with time zone NOT NULL DEFAULT now()
    )
  `);
  await client.query(`DELETE FROM ${DISPOSABLE_DB_MARKER_TABLE}`);
  await client.query(
    `INSERT INTO ${DISPOSABLE_DB_MARKER_TABLE} (run_id, db_name, role_name, marker_version)
     VALUES ($1, $2, $3, $4)`,
    [params.runId, params.dbName, params.roleName, DISPOSABLE_DB_MARKER_VERSION],
  );
}

async function applyDisposableSchemaAndMigrations(params: {
  runId: string;
  tplDbName: string;
  roleName: string;
  tplDbUrl: string;
}) {
  const env = buildIsolatedTestEnv({
    runId: params.runId,
    databaseUrl: params.tplDbUrl,
  });

  // 1. Push Drizzle schema exclusively to the disposable template database
  const pushRes = await runSubprocess(
    "pnpm",
    ["exec", "drizzle-kit", "push", "--force"],
    env,
    APP_ROOT,
  );
  if (pushRes.exitCode !== 0 || /error|failed|aborted/i.test(pushRes.output)) {
    throw new Error(`drizzle-kit push failed on disposable template ${params.tplDbName} (exit=${pushRes.exitCode}):\n${pushRes.output}`);
  }

  // 2. Re-ensure positive identity marker table (drizzle-kit push drops tables not in schema.ts),
  //    verify identity, then apply SQL migrations and session table exclusively inside the disposable template database.
  const client = new Client({ connectionString: params.tplDbUrl });
  await client.connect();
  try {
    await writeMarkerTable(client, {
      runId: params.runId,
      dbName: params.tplDbName,
      roleName: params.roleName,
    });
    const idCheck = await verifyDisposableDatabaseIdentity(client, {
      runId: params.runId,
      dbName: params.tplDbName,
      roleName: params.roleName,
    });
    if (!idCheck.ok) {
      throw new Error(`Disposable template identity check failed: ${idCheck.reasons.join(" ")}`);
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS "session" (
        "sid" varchar NOT NULL,
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL,
        CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE
      );
      CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
      ALTER TABLE tenants ADD COLUMN IF NOT EXISTS after_hours_multiplier REAL NOT NULL DEFAULT 1.5;
      ALTER TABLE quotes ADD COLUMN IF NOT EXISTS after_hours BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    const sqlFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => {
        // Apply numbered 0001..0010 migrations after base add_*.sql files
        const aNum = /^\d+_/.test(a) ? 1 : 0;
        const bNum = /^\d+_/.test(b) ? 1 : 0;
        if (aNum !== bNum) return aNum - bNum;
        return a.localeCompare(b);
      });

    for (const file of sqlFiles) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      await client.query(sql);
    }
    // Suites written before channel controls submit Enterprise and Partner inquiries. Open both in the
    // disposable template only; the 6A.2 suite sets the state it needs and checks the closed default.
    await client.query("UPDATE public_inquiry_channels SET is_open = TRUE");
  } finally {
    await client.end();
  }

  // 3. Run application's idempotent initializeBillingFoundation() exclusively against the disposable template DB
  const initRes = await runSubprocess(
    "pnpm",
    [
      "exec",
      "tsx",
      "-e",
      `import { initializeBillingFoundation } from "./server/billingState";
       import { pool } from "./server/db";
       (async () => {
         try { await initializeBillingFoundation(); }
         finally { await pool.end(); }
       })().catch((e) => { console.error(e); process.exit(1); });`,
    ],
    env,
    APP_ROOT,
  );
  if (initRes.exitCode !== 0) {
    throw new Error(`initializeBillingFoundation failed on disposable template ${params.tplDbName}:\n${initRes.output}`);
  }
}

async function cleanupDisposableResources(params: {
  adminPostgresUrl: string;
  runId: string;
  roleName: string;
  rolePassword: string;
  createdDbs: string[];
}): Promise<{ droppedDbs: string[]; droppedRole: boolean; errors: string[] }> {
  const droppedDbs: string[] = [];
  const errors: string[] = [];
  let droppedRole = false;

  const admin = new Client({ connectionString: params.adminPostgresUrl });
  await admin.connect();
  try {
    // Drop suite DBs first, template DB last
    const orderedDbs = [...params.createdDbs].reverse();
    for (const dbName of orderedDbs) {
      try {
        const { rows: [meta] } = await admin.query<{ comment: string | null }>(
          `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
          [dbName],
        );
        if (!meta) {
          continue; // Already dropped
        }

        let markerRow: {
          run_id: string;
          db_name: string;
          role_name: string;
          marker_version: string;
        } | null = null;

        const qDb = await quoteIdentSafe(dbName);
        if (dbName.endsWith("_tpl")) {
          await admin.query(`ALTER DATABASE ${qDb} WITH ALLOW_CONNECTIONS = true`).catch(() => {});
        }
        const checkClient = new Client({
          connectionString: buildDisposableDatabaseUrl({
            roleName: params.roleName,
            rolePassword: params.rolePassword,
            dbName,
          }),
        });
        try {
          await checkClient.connect();
          const { rows } = await checkClient.query<{
            run_id: string;
            db_name: string;
            role_name: string;
            marker_version: string;
          }>(`SELECT run_id, db_name, role_name, marker_version FROM ${DISPOSABLE_DB_MARKER_TABLE} LIMIT 1`);
          markerRow = rows[0] ?? null;
        } finally {
          await checkClient.end().catch(() => {});
        }

        const verdict = validateDisposableCleanupTarget({
          runId: params.runId,
          dbName,
          roleName: params.roleName,
          dbComment: meta.comment,
          markerRow,
        });
        if (!verdict.ok) {
          errors.push(`Refused to drop '${dbName}': ${verdict.reasons.join(" ")}`);
          continue;
        }

        await admin.query(`DROP DATABASE IF EXISTS ${qDb} WITH (FORCE)`);
        droppedDbs.push(dbName);
      } catch (err: any) {
        errors.push(`Failed to clean up database '${dbName}': ${err?.message ?? String(err)}`);
      }
    }

    const roleCheck = validateDisposableCleanupTarget({
      runId: params.runId,
      roleName: params.roleName,
    });
    if (roleCheck.ok) {
      try {
        const qRole = await quoteIdentSafe(params.roleName);
        await admin.query(`DROP ROLE IF EXISTS ${qRole}`);
        droppedRole = true;
      } catch (err: any) {
        errors.push(`Failed to drop role '${params.roleName}': ${err?.message ?? String(err)}`);
      }
    } else {
      errors.push(`Refused to drop role '${params.roleName}': ${roleCheck.reasons.join(" ")}`);
    }
  } finally {
    await admin.end().catch(() => {});
  }

  return { droppedDbs, droppedRole, errors };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const adminCheck = validateProvisionerAdminConfig({
    adminDatabaseUrl: process.env.DATABASE_URL,
    env: process.env,
  });
  if (!adminCheck.ok) {
    console.error(`[RegressionRunner] Refusing to start: ${adminCheck.reasons.join(" ")}`);
    process.exit(1);
  }

  const suites = discoverTestSuites({
    safetyOnly: opts.safetyOnly,
    suiteFilter: opts.suiteFilter,
  });
  if (suites.length === 0) {
    console.error("[RegressionRunner] No matching test suites found.");
    process.exit(1);
  }

  const runId = randomBytes(6).toString("hex");
  const roleName = formatDisposableRoleName(runId);
  const rolePassword = randomBytes(18).toString("hex");
  const tplDbName = formatDisposableDbName(runId, "tpl");
  const adminPostgresUrl = buildAdminPostgresUrl(process.env.DATABASE_URL!);
  const createdDbs: string[] = [];

  console.log(`[RegressionRunner] runId=${runId} suites=${suites.length} concurrency=${opts.concurrency} role=${roleName}`);

  let cleanedUp = false;
  const doCleanup = async () => {
    if (cleanedUp) return null;
    cleanedUp = true;
    return cleanupDisposableResources({
      adminPostgresUrl,
      runId,
      roleName,
      rolePassword,
      createdDbs,
    });
  };

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, async () => {
      console.error(`\n[RegressionRunner] Received ${sig}, cleaning up disposable resources...`);
      await doCleanup();
      process.exit(130);
    });
  }

  const startedAt = Date.now();
  const results: SuiteResult[] = [];
  let fatalError: Error | null = null;

  try {
    // 1. Provision dedicated least-privilege disposable role & template DB on helium:5432/postgres
    const admin = new Client({ connectionString: adminPostgresUrl });
    await admin.connect();
    try {
      const qRole = await quoteIdentSafe(roleName);
      const qTpl = await quoteIdentSafe(tplDbName);
      const comment = formatDisposableDbComment(runId);

      await admin.query(
        `CREATE ROLE ${qRole} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${rolePassword}'`,
      );
      await admin.query(`REVOKE ALL ON DATABASE heliumdb FROM ${qRole}`);
      await admin.query(`CREATE DATABASE ${qTpl} OWNER ${qRole}`);
      createdDbs.push(tplDbName);
      await admin.query(`COMMENT ON DATABASE ${qTpl} IS '${comment}'`);
    } finally {
      await admin.end();
    }

    // 2. Write positive disposable marker table and apply schema/migrations exclusively to template DB
    const tplDbUrl = buildDisposableDatabaseUrl({ roleName, rolePassword, dbName: tplDbName });
    const tplCheck = validateDisposableTestDatabaseConfig({
      databaseUrl: tplDbUrl,
      env: buildIsolatedTestEnv({ runId, databaseUrl: tplDbUrl }),
    });
    if (!tplCheck.ok) {
      throw new Error(`Template DB failed fail-closed guard: ${tplCheck.reasons.join(" ")}`);
    }

    const tplClient = new Client({ connectionString: tplDbUrl });
    await tplClient.connect();
    try {
      await writeMarkerTable(tplClient, { runId, dbName: tplDbName, roleName });
    } finally {
      await tplClient.end();
    }

    await applyDisposableSchemaAndMigrations({
      runId,
      tplDbName,
      roleName,
      tplDbUrl,
    });

    // 3. Clone an independent disposable database per suite so parallel workers NEVER share state
    const queue = suites.map((file, index) => ({
      file,
      slot: `s${String(index).padStart(2, "0")}`,
    }));

    // Clone databases sequentially (PostgreSQL rejects concurrent CREATE DATABASE from the same TEMPLATE)
    const workItems: Array<{ file: string; dbName: string; dbUrl: string }> = [];
    const cloneAdmin = new Client({ connectionString: adminPostgresUrl });
    await cloneAdmin.connect();
    try {
      const qRole = await quoteIdentSafe(roleName);
      const qTpl = await quoteIdentSafe(tplDbName);
      const comment = formatDisposableDbComment(runId);
      // Lock template DB against autovacuum/stray connections while cloning
      await cloneAdmin.query(`ALTER DATABASE ${qTpl} WITH ALLOW_CONNECTIONS = false`);
      await cloneAdmin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tplDbName],
      );
      for (const item of queue) {
        const dbName = formatDisposableDbName(runId, item.slot);
        const qDb = await quoteIdentSafe(dbName);
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await cloneAdmin.query(`CREATE DATABASE ${qDb} TEMPLATE ${qTpl} OWNER ${qRole}`);
            break;
          } catch (err: any) {
            if (err?.code === "55006" && attempt < 2) {
              await cloneAdmin.query(
                `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
                [tplDbName],
              );
              await new Promise((r) => setTimeout(r, 150));
              continue;
            }
            throw err;
          }
        }
        createdDbs.push(dbName);
        await cloneAdmin.query(`COMMENT ON DATABASE ${qDb} IS '${comment}'`);

        const dbUrl = buildDisposableDatabaseUrl({ roleName, rolePassword, dbName });
        const suiteClient = new Client({ connectionString: dbUrl });
        await suiteClient.connect();
        try {
          await writeMarkerTable(suiteClient, { runId, dbName, roleName });
          const verified = await verifyDisposableDatabaseIdentity(suiteClient, {
            runId,
            dbName,
            roleName,
          });
          if (!verified.ok) {
            throw new Error(`Identity verification failed for ${dbName}: ${verified.reasons.join(" ")}`);
          }
        } finally {
          await suiteClient.end();
        }
        workItems.push({ file: item.file, dbName, dbUrl });
      }
    } finally {
      await cloneAdmin.end();
    }

    // 4. Execute suites in parallel up to opts.concurrency, each with its own DB & sanitized env
    let cursor = 0;
    const workers = Array.from({ length: Math.min(opts.concurrency, workItems.length) }, async () => {
      while (cursor < workItems.length) {
        const idx = cursor++;
        const work = workItems[idx];
        const t0 = Date.now();
        const childEnv = buildIsolatedTestEnv({
          runId,
          databaseUrl: work.dbUrl,
        });
        const run = await runSubprocess(
          "pnpm",
          ["exec", "tsx", "--test", `server/${work.file}`],
          childEnv,
          APP_ROOT,
        );
        const counts = parseNodeTestSummary(run.output);
        const durationMs = Date.now() - t0;
        const result: SuiteResult = {
          file: work.file,
          dbName: work.dbName,
          exitCode: run.exitCode,
          durationMs,
          ...counts,
          output: run.output,
        };
        results.push(result);
        const status = run.exitCode === 0 ? "PASS" : "FAIL";
        console.log(
          `[${status}] ${work.file} (${work.dbName}) — pass=${counts.passed} fail=${counts.failed} skip=${counts.skipped} (${durationMs}ms)`,
        );
        if (run.exitCode !== 0 && !opts.jsonOut) {
          console.error(run.output);
        }
      }
    });

    await Promise.all(workers);
  } catch (err: any) {
    fatalError = err instanceof Error ? err : new Error(String(err));
    console.error(`[RegressionRunner] Fatal error: ${fatalError.message}`);
  } finally {
    const cleanup = await doCleanup();
    if (cleanup) {
      console.log(
        `[RegressionRunner] Cleanup: droppedDbs=${cleanup.droppedDbs.length}/${createdDbs.length} droppedRole=${cleanup.droppedRole} errors=${cleanup.errors.length}`,
      );
      if (cleanup.errors.length > 0) {
        console.error(`[RegressionRunner] Cleanup errors:\n${cleanup.errors.join("\n")}`);
      }
    }
  }

  results.sort((a, b) => a.file.localeCompare(b.file));
  const totalSuites = results.length;
  const failedSuites = results.filter((r) => r.exitCode !== 0).length;
  const totalPassed = results.reduce((s, r) => s + r.passed, 0);
  const totalFailed = results.reduce((s, r) => s + r.failed, 0);
  const totalSkipped = results.reduce((s, r) => s + r.skipped, 0);
  const totalDurationMs = Date.now() - startedAt;

  const summary = {
    runId,
    concurrency: opts.concurrency,
    totalSuites,
    passedSuites: totalSuites - failedSuites,
    failedSuites,
    totalTests: totalPassed + totalFailed + totalSkipped,
    totalPassed,
    totalFailed,
    totalSkipped,
    totalDurationMs,
    suites: results.map(({ output: _o, ...rest }) => rest),
  };

  if (opts.jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `\n[RegressionRunner] SUMMARY runId=${runId}: suites=${summary.passedSuites}/${summary.totalSuites} passed | tests=${summary.totalPassed} passed, ${summary.totalFailed} failed, ${summary.totalSkipped} skipped (${totalDurationMs}ms)`,
    );
  }

  if (fatalError || failedSuites > 0) {
    process.exit(1);
  }
}

void main();
