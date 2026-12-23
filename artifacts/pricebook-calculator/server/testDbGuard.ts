import type { PoolClient } from "pg";

export const APPROVED_TEST_DB_HOSTNAME = "helium" as const;
export const APPROVED_TEST_DB_PORT = "5432" as const;
export const DISPOSABLE_DB_MARKER_SCHEMA = "_pbc_test_meta" as const;
export const DISPOSABLE_DB_MARKER_TABLE = "_pbc_test_meta._pbc_test_db_marker" as const;
export const DISPOSABLE_DB_MARKER_VERSION = "pbc-disposable-test-db-v1" as const;

export const PROTECTED_DATABASE_NAMES = new Set([
  "heliumdb",
  "postgres",
  "template0",
  "template1",
  "replit",
  "neondb",
  "production",
  "prod",
]);

export const FORBIDDEN_PG_OVERRIDE_ENV_VARS = [
  "PGHOST",
  "PGHOSTADDR",
  "PGPORT",
  "PGDATABASE",
  "PGUSER",
  "PGPASSWORD",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGPASSFILE",
  "PGOPTIONS",
  "PGSSLMODE",
  "PGSSLROOTCERT",
  "PGSSLCERT",
  "PGSSLKEY",
  "PGCONNECT_TIMEOUT",
  "PGAPPNAME",
  "PGCLIENTENCODING",
] as const;

const RUN_ID_RE = /^[a-z0-9]{8,24}$/;
const DISPOSABLE_DB_RE = /^pbc_test_([a-z0-9]{8,24})(?:_([a-z0-9_]{1,24}))?$/;
const DISPOSABLE_ROLE_RE = /^pbc_test_role_([a-z0-9]{8,24})$/;

export class TestDatabaseGuardError extends Error {
  readonly code: string;
  readonly reasons: string[];

  constructor(code: string, reasons: string[]) {
    super(`[TestDbGuard:${code}] ${reasons.join(" ")}`);
    this.name = "TestDatabaseGuardError";
    this.code = code;
    this.reasons = reasons;
  }
}

export class ExternalServiceBlockedError extends Error {
  readonly service: string;

  constructor(service: string) {
    super(`[TestIsolation] External service '${service}' is blocked during regression-test execution.`);
    this.name = "ExternalServiceBlockedError";
    this.service = service;
  }
}

export interface ValidationResult {
  ok: boolean;
  reasons: string[];
  parsed?: {
    hostname: string;
    port: string;
    database: string;
    username: string;
    runId: string;
  };
}

export function isTestExecutionContext(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): boolean {
  if (env.NODE_ENV === "test" || env.PBC_TEST_MODE === "1") {
    return true;
  }
  const hasTestArg = (list: readonly string[]) =>
    list.some((arg) => arg === "--test" || /\.test\.(?:ts|js|mts|mjs|cts|cjs)$/.test(arg));
  return hasTestArg(argv) || hasTestArg(execArgv);
}

export function formatDisposableDbComment(runId: string): string {
  return `${DISPOSABLE_DB_MARKER_VERSION}:${runId}`;
}

export function formatDisposableRoleName(runId: string): string {
  return `pbc_test_role_${runId}`;
}

export function formatDisposableDbName(runId: string, slot?: string): string {
  const cleanSlot = slot ? slot.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 24) : "";
  return cleanSlot ? `pbc_test_${runId}_${cleanSlot}` : `pbc_test_${runId}`;
}

/**
 * Strictly validates that a database connection target is an explicitly provisioned
 * disposable development test database — BEFORE any network socket or pg.Pool is created.
 */
export function validateDisposableTestDatabaseConfig(params: {
  databaseUrl?: string | null;
  env?: NodeJS.ProcessEnv;
}): ValidationResult {
  const env = params.env ?? process.env;
  const databaseUrl = params.databaseUrl ?? env.DATABASE_URL;
  const reasons: string[] = [];

  // 1. Reject deployment / production environments unconditionally
  if (env.REPLIT_DEPLOYMENT && env.REPLIT_DEPLOYMENT !== "0" && env.REPLIT_DEPLOYMENT.toLowerCase() !== "false") {
    reasons.push("Refusing test database connection in a deployed environment (REPLIT_DEPLOYMENT is set).");
  }
  if (env.NODE_ENV === "production") {
    reasons.push("Refusing test database connection when NODE_ENV=production.");
  }

  // 2. Require explicit disposable test isolation markers (do not rely solely on NODE_ENV=test)
  if (env.PBC_TEST_DB_ISOLATED !== "1") {
    reasons.push("Missing explicit disposable isolation marker (PBC_TEST_DB_ISOLATED=1).");
  }
  const runId = (env.PBC_TEST_RUN_ID ?? "").trim();
  if (!RUN_ID_RE.test(runId)) {
    reasons.push("Missing or invalid PBC_TEST_RUN_ID (expected 8-24 lowercase alphanumeric characters).");
  }

  // 3. Reject any PG* environment overrides that could silently redirect libpq/pg
  for (const key of FORBIDDEN_PG_OVERRIDE_ENV_VARS) {
    if (env[key] !== undefined && env[key] !== "") {
      reasons.push(`Unsupported PostgreSQL environment override '${key}' is forbidden in test mode.`);
    }
  }

  // 4. Static DATABASE_URL validation
  if (!databaseUrl || typeof databaseUrl !== "string") {
    reasons.push("DATABASE_URL is missing or empty.");
    return { ok: false, reasons };
  }
  if (databaseUrl !== databaseUrl.trim()) {
    reasons.push("DATABASE_URL contains ambiguous leading or trailing whitespace.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    reasons.push("DATABASE_URL could not be parsed as a valid URL.");
    return { ok: false, reasons };
  }

  if (parsedUrl.protocol !== "postgresql:" && parsedUrl.protocol !== "postgres:") {
    reasons.push("DATABASE_URL must use postgresql: or postgres: protocol.");
  }

  // Detect multi-host authorities (e.g. postgresql://u:p@helium,prod.db/...)
  const authority = databaseUrl.slice(parsedUrl.protocol.length + 2).split(/[/?#]/)[0] ?? "";
  const hostPart = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  if (hostPart.includes(",")) {
    reasons.push("Ambiguous multi-host DATABASE_URL authority is rejected.");
  }

  if (parsedUrl.hash) {
    reasons.push("DATABASE_URL must not contain a URL fragment.");
  }

  if (parsedUrl.hostname !== APPROVED_TEST_DB_HOSTNAME) {
    reasons.push(
      `DATABASE_URL hostname '${parsedUrl.hostname}' is rejected; only internal development host '${APPROVED_TEST_DB_HOSTNAME}' is permitted for disposable tests.`,
    );
  }

  const port = parsedUrl.port || APPROVED_TEST_DB_PORT;
  if (parsedUrl.port && parsedUrl.port !== APPROVED_TEST_DB_PORT) {
    reasons.push(`DATABASE_URL port '${parsedUrl.port}' is rejected; expected '${APPROVED_TEST_DB_PORT}'.`);
  }

  const rawPath = parsedUrl.pathname.replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("/")) {
    reasons.push("DATABASE_URL database pathname is missing or malformed.");
  }
  if (PROTECTED_DATABASE_NAMES.has(rawPath.toLowerCase())) {
    reasons.push(`Refusing test connection to protected persistent database '${rawPath}'.`);
  }

  const dbMatch = DISPOSABLE_DB_RE.exec(rawPath);
  if (!dbMatch) {
    reasons.push(
      `Database '${rawPath}' does not match required disposable test database naming convention (pbc_test_<runId>[_<slot>]).`,
    );
  } else if (runId && dbMatch[1] !== runId) {
    reasons.push(
      `Database run identifier '${dbMatch[1]}' does not match PBC_TEST_RUN_ID '${runId}'.`,
    );
  }

  const username = decodeURIComponent(parsedUrl.username || "");
  const roleMatch = DISPOSABLE_ROLE_RE.exec(username);
  if (!roleMatch) {
    reasons.push(
      `Database role '${username || "<empty>"}' is rejected; disposable tests require dedicated role pbc_test_role_<runId>.`,
    );
  } else if (runId && roleMatch[1] !== runId) {
    reasons.push(
      `Database role run identifier '${roleMatch[1]}' does not match PBC_TEST_RUN_ID '${runId}'.`,
    );
  }

  // Strictly allow only optional sslmode=disable with no duplicate keys
  const seenParams = new Set<string>();
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (seenParams.has(lk)) {
      reasons.push(`Duplicate query parameter '${k}' in DATABASE_URL is rejected.`);
      continue;
    }
    seenParams.add(lk);
    if (lk === "sslmode") {
      if (v !== "disable") {
        reasons.push(`Unsupported sslmode='${v}' in disposable test DATABASE_URL.`);
      }
    } else {
      reasons.push(`Unsupported DATABASE_URL query parameter '${k}' is rejected.`);
    }
  }

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }

  return {
    ok: true,
    reasons: [],
    parsed: {
      hostname: parsedUrl.hostname,
      port,
      database: rawPath,
      username,
      runId,
    },
  };
}

/**
 * Validates that the provisioning (admin) database URL used ONLY by the runner to create/drop
 * disposable databases targets the approved internal development host helium:5432/heliumdb
 * and is never invoked in production/deployment.
 */
export function validateProvisionerAdminConfig(params: {
  adminDatabaseUrl?: string | null;
  env?: NodeJS.ProcessEnv;
}): ValidationResult {
  const env = params.env ?? process.env;
  const adminUrl = params.adminDatabaseUrl ?? env.DATABASE_URL;
  const reasons: string[] = [];

  if (env.REPLIT_DEPLOYMENT && env.REPLIT_DEPLOYMENT !== "0" && env.REPLIT_DEPLOYMENT.toLowerCase() !== "false") {
    reasons.push("Refusing disposable test provisioning in a deployed environment.");
  }
  if (env.NODE_ENV === "production") {
    reasons.push("Refusing disposable test provisioning when NODE_ENV=production.");
  }
  if (!adminUrl || typeof adminUrl !== "string" || adminUrl !== adminUrl.trim()) {
    reasons.push("Admin DATABASE_URL is missing or contains whitespace.");
    return { ok: false, reasons };
  }
  let parsed: URL;
  try {
    parsed = new URL(adminUrl);
  } catch {
    reasons.push("Admin DATABASE_URL is malformed.");
    return { ok: false, reasons };
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    reasons.push("Admin DATABASE_URL must use postgresql: or postgres: protocol.");
  }
  if (parsed.hostname !== APPROVED_TEST_DB_HOSTNAME) {
    reasons.push(`Admin DATABASE_URL hostname '${parsed.hostname}' is not approved internal host '${APPROVED_TEST_DB_HOSTNAME}'.`);
  }
  if (parsed.port && parsed.port !== APPROVED_TEST_DB_PORT) {
    reasons.push(`Admin DATABASE_URL port '${parsed.port}' is not '${APPROVED_TEST_DB_PORT}'.`);
  }
  const dbName = parsed.pathname.replace(/^\/+/, "");
  if (dbName !== "heliumdb" && dbName !== "postgres") {
    reasons.push(`Admin DATABASE_URL database '${dbName}' is unexpected.`);
  }
  // Host workspace shells on Replit may set PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD matching DATABASE_URL.
  // Reject any non-matching or unsupported PG* overrides; test subprocesses still strip & forbid ALL PG* vars.
  const hostAllowedPg = new Set(["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]);
  for (const key of FORBIDDEN_PG_OVERRIDE_ENV_VARS) {
    const val = env[key];
    if (val === undefined || val === "") continue;
    if (!hostAllowedPg.has(key)) {
      reasons.push(`Unsupported PostgreSQL environment override '${key}' is forbidden during provisioning.`);
    } else if (key === "PGHOST" && val !== parsed.hostname) {
      reasons.push(`PGHOST '${val}' conflicts with DATABASE_URL host '${parsed.hostname}'.`);
    } else if (key === "PGPORT" && val !== (parsed.port || APPROVED_TEST_DB_PORT)) {
      reasons.push(`PGPORT '${val}' conflicts with DATABASE_URL port.`);
    } else if (key === "PGDATABASE" && val !== dbName) {
      reasons.push(`PGDATABASE '${val}' conflicts with DATABASE_URL database '${dbName}'.`);
    } else if (key === "PGUSER" && val !== decodeURIComponent(parsed.username || "")) {
      reasons.push(`PGUSER '${val}' conflicts with DATABASE_URL user.`);
    }
  }
  if (reasons.length > 0) {
    return { ok: false, reasons };
  }
  return {
    ok: true,
    reasons: [],
    parsed: {
      hostname: parsed.hostname,
      port: parsed.port || APPROVED_TEST_DB_PORT,
      database: dbName,
      username: decodeURIComponent(parsed.username || ""),
      runId: "provisioner",
    },
  };
}

/**
 * Guard invoked BEFORE any pg.Pool / Drizzle / StripeSync connection is constructed.
 * Leaves normal development/production application execution completely unchanged,
 * while failing closed for any test execution that lacks a verified disposable target.
 */
export function assertSafeDatabaseTarget(
  databaseUrl: string | undefined = process.env.DATABASE_URL,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): { mode: "application" | "disposable_test"; database?: string; runId?: string } {
  if (!isTestExecutionContext(env, argv, execArgv)) {
    return { mode: "application" };
  }
  const res = validateDisposableTestDatabaseConfig({ databaseUrl, env });
  if (!res.ok || !res.parsed) {
    throw new TestDatabaseGuardError("UNSAFE_TEST_DB_TARGET", res.reasons);
  }
  return {
    mode: "disposable_test",
    database: res.parsed.database,
    runId: res.parsed.runId,
  };
}

/**
 * Guard for schema synchronization (drizzle-kit). Unlike assertSafeDatabaseTarget, there is no
 * "application" pass-through: every target that is not a fully identified disposable test
 * database (isolation markers, run id, approved host, per-run database AND role) is rejected.
 * Purely static, so it runs before any network connection.
 */
export function assertSchemaPushTarget(
  databaseUrl: string | undefined = process.env.DATABASE_URL,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // An empty string (not undefined) stops the validator falling back to env.DATABASE_URL.
  const res = validateDisposableTestDatabaseConfig({ databaseUrl: databaseUrl ?? "", env });
  if (!res.ok) {
    throw new TestDatabaseGuardError("SCHEMA_PUSH_BLOCKED", [
      "Schema push is disabled for persistent and unrecognized databases.",
      "Apply reviewed, numbered SQL migrations instead (docs/database-change-policy.md).",
      ...res.reasons,
    ]);
  }
}

/**
 * Validates that a cleanup target positively belongs to the current test run
 * BEFORE issuing DROP DATABASE or DROP ROLE.
 */
export function validateDisposableCleanupTarget(params: {
  runId: string;
  dbName?: string;
  roleName?: string;
  dbComment?: string | null;
  markerRow?: {
    run_id: string;
    db_name: string;
    role_name: string;
    marker_version: string;
  } | null;
}): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!RUN_ID_RE.test(params.runId)) {
    reasons.push("Invalid runId for cleanup.");
  }

  if (params.dbName !== undefined) {
    if (PROTECTED_DATABASE_NAMES.has(params.dbName.toLowerCase())) {
      reasons.push(`Refusing to drop protected database '${params.dbName}'.`);
    }
    const m = DISPOSABLE_DB_RE.exec(params.dbName);
    if (!m || m[1] !== params.runId) {
      reasons.push(`Database '${params.dbName}' does not match current runId '${params.runId}'.`);
    }
    const expectedComment = formatDisposableDbComment(params.runId);
    if (params.dbComment !== expectedComment) {
      reasons.push(
        `Database '${params.dbName}' comment '${params.dbComment ?? "<none>"}' does not match expected '${expectedComment}'.`,
      );
    }
    if (!params.markerRow) {
      reasons.push(`Database '${params.dbName}' is missing positive identity marker table row.`);
    } else {
      if (params.markerRow.marker_version !== DISPOSABLE_DB_MARKER_VERSION) {
        reasons.push(`Unexpected marker_version '${params.markerRow.marker_version}'.`);
      }
      if (params.markerRow.run_id !== params.runId) {
        reasons.push(`Marker run_id '${params.markerRow.run_id}' does not match '${params.runId}'.`);
      }
      if (params.markerRow.db_name !== params.dbName) {
        reasons.push(`Marker db_name '${params.markerRow.db_name}' does not match '${params.dbName}'.`);
      }
      if (params.roleName && params.markerRow.role_name !== params.roleName) {
        reasons.push(`Marker role_name '${params.markerRow.role_name}' does not match '${params.roleName}'.`);
      }
    }
  }

  if (params.roleName !== undefined) {
    const rm = DISPOSABLE_ROLE_RE.exec(params.roleName);
    if (!rm || rm[1] !== params.runId) {
      reasons.push(`Role '${params.roleName}' does not match current runId '${params.runId}'.`);
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * Independently verifies the live PostgreSQL connection belongs to the expected
 * disposable test database and role via current_database(), current_user,
 * pg_shdescription, and the _pbc_test_db_marker table.
 */
export async function verifyDisposableDatabaseIdentity(
  client: Pick<PoolClient, "query">,
  expected: { runId: string; dbName: string; roleName: string },
): Promise<{ ok: boolean; reasons: string[] }> {
  const { rows: [ctx] } = await client.query<{
    db: string;
    usr: string;
    comment: string | null;
  }>(
    `SELECT current_database() AS db,
            current_user AS usr,
            shobj_description(d.oid, 'pg_database') AS comment
       FROM pg_database d
      WHERE d.datname = current_database()`,
  );

  let markerRow: {
    run_id: string;
    db_name: string;
    role_name: string;
    marker_version: string;
  } | null = null;
  try {
    const { rows } = await client.query<{
      run_id: string;
      db_name: string;
      role_name: string;
      marker_version: string;
    }>(`SELECT run_id, db_name, role_name, marker_version FROM ${DISPOSABLE_DB_MARKER_TABLE} LIMIT 1`);
    markerRow = rows[0] ?? null;
  } catch {
    markerRow = null;
  }

  const reasons: string[] = [];
  if (!ctx || ctx.db !== expected.dbName) {
    reasons.push(`Connected database '${ctx?.db ?? "<unknown>"}' does not match expected '${expected.dbName}'.`);
  }
  if (!ctx || ctx.usr !== expected.roleName) {
    reasons.push(`Connected role '${ctx?.usr ?? "<unknown>"}' does not match expected '${expected.roleName}'.`);
  }

  const check = validateDisposableCleanupTarget({
    runId: expected.runId,
    dbName: expected.dbName,
    roleName: expected.roleName,
    dbComment: ctx?.comment ?? null,
    markerRow,
  });
  reasons.push(...check.reasons);

  return { ok: reasons.length === 0, reasons };
}

/**
 * Builds a strictly allowlisted child environment for test subprocesses.
 * Never copies real Stripe, Resend, Clerk, Ngrok, ServiceTitan, Replit Connector,
 * or persistent DATABASE_URL credentials into regression test processes.
 */
const ALLOWED_PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TZ",
  "LANG",
  "LC_ALL",
  "NODE_OPTIONS",
  "NO_COLOR",
  "FORCE_COLOR",
] as const;

export function buildIsolatedTestEnv(params: {
  runId: string;
  databaseUrl: string;
  baseEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const baseEnv = params.baseEnv ?? process.env;
  const child: NodeJS.ProcessEnv = {};

  for (const key of ALLOWED_PASSTHROUGH_ENV_KEYS) {
    if (baseEnv[key] !== undefined) {
      child[key] = baseEnv[key];
    }
  }

  child.NODE_ENV = "test";
  child.PBC_TEST_MODE = "1";
  child.PBC_TEST_DB_ISOLATED = "1";
  child.PBC_TEST_RUN_ID = params.runId;
  child.DATABASE_URL = params.databaseUrl;
  child.EMAIL_DELIVERY_MODE = "suppressed";
  child.PBC_BLOCK_EXTERNAL_SERVICES = "1";
  child.SESSION_SECRET = `test-only-ephemeral-secret-${params.runId}`;
  child.RESEND_FROM_EMAIL = "noreply@test-isolated.invalid";
  child.RESEND_REPLY_TO = "support@test-isolated.invalid";
  child.EMAIL_TEST_RECIPIENT_ALLOWLIST = "isolated-test@test-isolated.invalid";

  if (params.extraEnv) {
    for (const [k, v] of Object.entries(params.extraEnv)) {
      child[k] = v;
    }
  }

  // Validate the assembled child env itself fails closed before returning
  const check = validateDisposableTestDatabaseConfig({
    databaseUrl: child.DATABASE_URL,
    env: child,
  });
  if (!check.ok) {
    throw new TestDatabaseGuardError("INVALID_SUBPROCESS_TEST_ENV", check.reasons);
  }

  return child;
}

/**
 * Blocks external service side effects (Stripe mutations, Resend delivery,
 * ServiceTitan writes, public tunnel activation) when running in test mode.
 */
export function assertExternalServiceAllowed(
  serviceName: "stripe" | "resend" | "servicetitan_write" | "public_tunnel",
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): void {
  if (env.PBC_BLOCK_EXTERNAL_SERVICES === "1" || isTestExecutionContext(env, argv, execArgv)) {
    throw new ExternalServiceBlockedError(serviceName);
  }
}
