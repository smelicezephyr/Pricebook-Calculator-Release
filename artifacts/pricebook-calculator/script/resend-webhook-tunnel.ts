import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import {
  APPROVED_DEV_DB_NAME,
  APPROVED_NGROK_PUBLIC_URL,
  createResendWebhookGateway,
  evaluateDevelopmentGatewaySafety,
  isNonDeploymentIndicator,
  RESEND_GATEWAY_HOST,
  RESEND_GATEWAY_PORT,
  RESEND_UPSTREAM_HOST,
  RESEND_UPSTREAM_PORT,
  validateDevelopmentDatabaseConfig,
  type DevelopmentSafetyResult,
  type DevelopmentSafetySnapshot,
  type ResendTunnelTransport,
  type ResendWebhookGatewayOptions,
  type ResendWebhookGatewayServer,
} from "../server/resendWebhookGateway";

export const MANUAL_ACTIVATION_FLAG = "--activate-dev-resend-tunnel" as const;
export const LOCAL_LIFECYCLE_CHECK_FLAG = "--local-lifecycle-check" as const;
export const TRANSPORT_FLAG_PREFIX = "--transport=" as const;
export const MAX_TUNNEL_LIFETIME_MS = 15 * 60 * 1000; // 15 minutes hard cap
export const CHILD_TERMINATION_GRACE_MS = 3_000;
export const UPSTREAM_IDENTITY_POLL_INTERVAL_MS = 2_000;

export const APPROVED_NGROK_BINARY_PATH = fileURLToPath(
  new URL("../../../.local/bin/ngrok", import.meta.url),
);

const NGROK_CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "TERM",
  "TZ",
] as const;

const FORBIDDEN_OVERRIDE_FLAGS = [
  "--url",
  "--domain",
  "--port",
  "--upstream",
  "--target",
  "--host",
] as const;

export function parseTransportSelection(argv: readonly string[]): ResendTunnelTransport {
  for (const arg of argv) {
    for (const forbidden of FORBIDDEN_OVERRIDE_FLAGS) {
      if (arg === forbidden || arg.startsWith(`${forbidden}=`)) {
        throw new Error(`Unsupported or forbidden override argument '${forbidden}' rejected.`);
      }
    }
  }

  let selected: ResendTunnelTransport | null = null;
  for (const arg of argv) {
    if (arg === "--transport") {
      throw new Error("Transport must be specified as --transport=cloudflare or --transport=ngrok.");
    }
    if (!arg.startsWith(TRANSPORT_FLAG_PREFIX)) continue;
    if (selected !== null) {
      throw new Error("Duplicate --transport argument rejected.");
    }
    const raw = arg.slice(TRANSPORT_FLAG_PREFIX.length).trim().toLowerCase();
    if (raw === "cloudflare" || raw === "ngrok") {
      selected = raw;
    } else {
      throw new Error(`Unknown tunnel transport '${raw}' rejected. Approved values: cloudflare, ngrok.`);
    }
  }

  return selected ?? "cloudflare";
}

export function buildCloudflaredArgs(gatewayPort: number = RESEND_GATEWAY_PORT): readonly string[] {
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1 || gatewayPort > 65535 || gatewayPort === RESEND_UPSTREAM_PORT) {
    throw new Error("Invalid gateway port for cloudflared tunnel.");
  }
  return [
    "tunnel",
    "--url",
    `http://${RESEND_GATEWAY_HOST}:${gatewayPort}`,
    "--protocol",
    "http2",
    "--no-autoupdate",
  ] as const;
}

export function buildNgrokArgs(
  gatewayPort: number = RESEND_GATEWAY_PORT,
  isolatedConfigPath?: string,
): readonly string[] {
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1 || gatewayPort > 65535 || gatewayPort === RESEND_UPSTREAM_PORT) {
    throw new Error("Invalid gateway port for ngrok tunnel; main application port cannot be selected.");
  }
  const args: string[] = [
    "http",
    `http://${RESEND_GATEWAY_HOST}:${gatewayPort}`,
    "--url",
    APPROVED_NGROK_PUBLIC_URL,
    "--inspect=false",
  ];
  if (isolatedConfigPath) {
    args.push("--config", isolatedConfigPath);
  }
  args.push("--log", "stdout", "--log-format", "logfmt", "--log-level", "warn");
  return args;
}

export function buildNgrokChildEnv(
  parentEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const rawToken = parentEnv.NGROK_AUTHTOKEN;
  if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
    throw new Error("NGROK_AUTHTOKEN is missing or blank.");
  }

  const childEnv: Record<string, string> = {
    NGROK_AUTHTOKEN: rawToken.trim(),
  };

  for (const key of NGROK_CHILD_ENV_ALLOWLIST) {
    const val = parentEnv[key];
    if (typeof val === "string" && val.length > 0) {
      childEnv[key] = val;
    }
  }

  return childEnv;
}

export interface IsolatedNgrokConfigHandle {
  configPath: string;
  content: string;
  cleanup: () => void;
}

export function createIsolatedNgrokConfig(): IsolatedNgrokConfigHandle {
  const dir = mkdtempSync(join(tmpdir(), "pb-resend-ngrok-"));
  const configPath = join(dir, "ngrok.yml");
  const content = 'version: "3"\nagent:\n  web_addr: false\n';
  writeFileSync(configPath, content, { mode: 0o600, encoding: "utf8" });
  return {
    configPath,
    content,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    },
  };
}

export interface TunnelChildLike {
  pid?: number;
  killed: boolean;
  exitCode: number | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on: (event: string, listener: (...args: any[]) => void) => any;
}

export interface ConnectedDbVerificationResult {
  currentDatabase: string | null;
  launchFlagsAllFalse: boolean;
}

export interface VerifiedUpstreamIdentity {
  pid: number;
  startTimeTicks: string;
  socketInode: string;
  listenHost: string;
  listenPort: number;
}

export interface ProcIdentityReader {
  readListeningSocketInodes: (port: number, expectedHost: string) => string[];
  readProcStat: (pid: number) => string;
  readPidSocketInodes: (pid: number) => string[];
}

export interface UpstreamVerificationResult {
  reachable: boolean;
  publicRegistrationOpen: boolean;
  upstreamDatabaseVerified: boolean;
  upstreamPid?: number;
  upstreamIdentity?: VerifiedUpstreamIdentity;
  reason?: string;
}

export interface EmailSafetyConfigLike {
  isDevelopmentEnv: boolean;
  deliveryMode: string;
  productionDeliveryLocked: boolean;
  webhookSecretConfigured: boolean;
}

export interface SafetyVerificationDeps {
  env?: Record<string, string | undefined>;
  readEmailConfig?: () => Promise<EmailSafetyConfigLike>;
  /**
   * Invoked ONLY AFTER static development environment + static DATABASE_URL validation pass.
   * Receives the exact validated effectiveDatabaseUrl string.
   */
  verifyConnectedDatabase?: (effectiveDatabaseUrl: string) => Promise<ConnectedDbVerificationResult>;
  verifyCommercialLaunchState?: (effectiveDatabaseUrl: string) => Promise<boolean>;
  /**
   * Invoked ONLY AFTER connected development database identity passes.
   * Verifies the actual running upstream Express process on 127.0.0.1:24997.
   */
  verifyUpstreamApplication?: (params: {
    targetPort: number;
    expectedDatabaseUrl: string;
    expectedReplitDevDomain: string;
  }) => Promise<UpstreamVerificationResult>;
  onStage?: (stage: string) => void;
}

export interface SpawnTunnelOptions {
  env?: Record<string, string>;
  shell: false;
}

export interface ResendTunnelLauncherOptions {
  argv: string[];
  gatewayPort?: number;
  targetPort?: number;
  maxLifetimeMs?: number;
  childGraceMs?: number;
  upstreamIdentityPollMs?: number;
  gatewayOptions?: ResendWebhookGatewayOptions;
  /** Test-only direct snapshot override or step-level dependency injection. */
  loadSafetySnapshot?: () => Promise<DevelopmentSafetySnapshot>;
  safetyDeps?: SafetyVerificationDeps;
  /** Injectable spawner for isolated lifecycle tests (never uses shell interpolation). */
  spawnTunnel?: (command: string, args: readonly string[], spawnOptions?: SpawnTunnelOptions) => TunnelChildLike;
  /** Optional parent env override for isolated tests. */
  env?: Record<string, string | undefined>;
  /** Optional isolated ngrok config factory override for unit tests. */
  createNgrokConfig?: () => IsolatedNgrokConfigHandle;
  /** Test-only recorded upstream identity & /proc reader injection. */
  upstreamIdentity?: VerifiedUpstreamIdentity;
  procIdentityReader?: ProcIdentityReader;
  /** When true, runs local lifecycle verification without spawning a tunnel binary. */
  localOnly?: boolean;
  /** Optional hook invoked once the gateway is bound and tunnel startup begins. */
  onReady?: (info: { host: string; port: number; transport: ResendTunnelTransport; server: ResendWebhookGatewayServer; child: TunnelChildLike | null }) => void;
  /** Optional hook invoked when shutdown finishes. */
  onShutdown?: (reason: string) => void;
  /** Register process SIGINT/SIGTERM listeners (default true in CLI, false in unit tests). */
  registerSignalHandlers?: boolean;
}

export interface ResendTunnelHandle {
  host: string;
  port: number;
  transport: ResendTunnelTransport;
  server: ResendWebhookGatewayServer;
  child: TunnelChildLike | null;
  upstreamIdentity: VerifiedUpstreamIdentity | null;
  shutdown: (reason: string) => Promise<void>;
  done: Promise<{ reason: string; exitCode: number }>;
}

/**
 * Opens a temporary read-only PostgreSQL client using the EXACT statically validated
 * connection string (never a separately resolved pool) to confirm `current_database() === 'heliumdb'`
 * and disabled commercial launch flags. Closes the client in `finally`.
 */
async function defaultVerifyConnectedDatabase(effectiveDatabaseUrl: string, readFlags = false): Promise<ConnectedDbVerificationResult> {
  const pgModule = await import("pg");
  const ClientCtor = pgModule.Client ?? pgModule.default?.Client;
  const client = new ClientCtor({
    connectionString: effectiveDatabaseUrl,
    connectionTimeoutMillis: 3_000,
    query_timeout: 3_000,
    options: "-c default_transaction_read_only=on",
  });

  try {
    await client.connect();
    const dbRes = await client.query(`SELECT current_database() AS db_name`);
    const currentDatabase = typeof dbRes.rows[0]?.db_name === "string" ? dbRes.rows[0].db_name : null;

    let launchFlagsAllFalse = false;
    if (readFlags && currentDatabase === APPROVED_DEV_DB_NAME) {
      const flagRes = await client.query(
        `SELECT public_registration_open, customer_checkout_enabled, live_billing_enabled, production_enforcement_enabled
         FROM billing_launch_state
         LIMIT 1`,
      );
      const row = flagRes.rows[0];
      launchFlagsAllFalse = Boolean(
        row &&
          row.public_registration_open === false &&
          row.customer_checkout_enabled === false &&
          row.live_billing_enabled === false &&
          row.production_enforcement_enabled === false,
      );
    }

    return { currentDatabase, launchFlagsAllFalse };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Robustly extracts field 22 (`starttime`) from `/proc/<pid>/stat`, handling
 * executable `comm` names that contain spaces, parentheses, or special characters
 * by anchoring on the LAST `)` character.
 */
export function parseProcStatStartTime(statContent: string): string | null {
  if (typeof statContent !== "string" || statContent.length === 0) return null;
  const openParen = statContent.indexOf("(");
  const lastParen = statContent.lastIndexOf(")");
  if (openParen < 1 || lastParen <= openParen) return null;
  const afterComm = statContent.slice(lastParen + 1).trim();
  if (afterComm.length === 0) return null;
  const fields = afterComm.split(/\s+/);
  // Field 3 (state) is fields[0]; field 22 (starttime) is fields[19].
  const startTime = fields[19];
  if (typeof startTime !== "string" || !/^\d+$/.test(startTime)) {
    return null;
  }
  return startTime;
}

const APPROVED_LOOPBACK_HEX_ADDRS = new Set([
  "0100007F", // 127.0.0.1 in /proc/net/tcp (little-endian)
  "00000000", // 0.0.0.0 in /proc/net/tcp (wildcard accepting 127.0.0.1)
  "00000000000000000000000001000000", // ::1 in /proc/net/tcp6
  "00000000000000000000000000000000", // :: in /proc/net/tcp6 (dual-stack accepting 127.0.0.1)
  "0000000000000000FFFF00000100007F", // ::ffff:127.0.0.1 in /proc/net/tcp6
]);

function readDefaultListeningSocketInodes(port: number, _expectedHost: string): string[] {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes: string[] = [];
  for (const procPath of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      const lines = readFileSync(procPath, "utf8").split("\n").slice(1);
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        const localAddr = cols[1];
        const state = cols[3];
        const inode = cols[9];
        const colonIdx = localAddr.lastIndexOf(":");
        if (colonIdx <= 0) continue;
        const addrHex = localAddr.slice(0, colonIdx).toUpperCase();
        const addrPortHex = localAddr.slice(colonIdx + 1).toUpperCase();
        if (
          state === "0A" &&
          addrPortHex === portHex &&
          APPROVED_LOOPBACK_HEX_ADDRS.has(addrHex) &&
          inode &&
          inode !== "0"
        ) {
          inodes.push(inode);
        }
      }
    } catch {
      // ignore missing proc table variant
    }
  }
  return inodes;
}

function readDefaultPidSocketInodes(pid: number): string[] {
  const fds = readdirSync(`/proc/${pid}/fd`);
  const inodes: string[] = [];
  for (const fd of fds) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (target.startsWith("socket:[") && target.endsWith("]")) {
        inodes.push(target.slice(8, -1));
      }
    } catch {
      // ignore transient closed fd
    }
  }
  return inodes;
}

export const defaultProcIdentityReader: ProcIdentityReader = {
  readListeningSocketInodes: readDefaultListeningSocketInodes,
  readProcStat: (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8"),
  readPidSocketInodes: readDefaultPidSocketInodes,
};

/**
 * Verifies that the previously authenticated upstream Express process is still
 * alive, has the exact same kernel start time (preventing PID reuse), and still
 * owns the exact listening socket inode on the expected loopback port.
 * Always fails closed on missing, unreadable, or ambiguous `/proc` metadata.
 */
export function verifyUpstreamIdentityContinuity(
  expected: VerifiedUpstreamIdentity | null | undefined,
  reader: ProcIdentityReader = defaultProcIdentityReader,
): { ok: boolean; reason?: string } {
  if (
    !expected ||
    !Number.isInteger(expected.pid) ||
    expected.pid <= 0 ||
    !expected.startTimeTicks ||
    !/^\d+$/.test(expected.startTimeTicks) ||
    !expected.socketInode ||
    expected.socketInode === "0" ||
    expected.listenHost !== RESEND_UPSTREAM_HOST ||
    !Number.isInteger(expected.listenPort) ||
    expected.listenPort < 1 ||
    expected.listenPort > 65535
  ) {
    return { ok: false, reason: "Recorded upstream identity is missing or malformed." };
  }

  let statRaw: string;
  try {
    statRaw = reader.readProcStat(expected.pid);
  } catch {
    return { ok: false, reason: "Upstream process /proc stat metadata is unavailable or unreadable." };
  }

  const currentStartTime = parseProcStatStartTime(statRaw);
  if (!currentStartTime || currentStartTime !== expected.startTimeTicks) {
    return { ok: false, reason: "Upstream process exited or PID was reused with a different start time." };
  }

  let listeningInodes: string[];
  try {
    listeningInodes = reader.readListeningSocketInodes(expected.listenPort, expected.listenHost);
  } catch {
    return { ok: false, reason: "Unable to read listening socket table for upstream port." };
  }

  const uniqueListening = Array.from(new Set(listeningInodes.filter((x) => x && x !== "0")));
  if (uniqueListening.length !== 1 || uniqueListening[0] !== expected.socketInode) {
    return { ok: false, reason: "Upstream listening socket inode changed, disappeared, or became ambiguous." };
  }

  let pidInodes: string[];
  try {
    pidInodes = reader.readPidSocketInodes(expected.pid);
  } catch {
    return { ok: false, reason: "Unable to inspect file descriptors for verified upstream process." };
  }

  if (!pidInodes.includes(expected.socketInode)) {
    return { ok: false, reason: "Verified upstream process no longer owns the expected listening socket." };
  }

  return { ok: true };
}

function findListeningSocketInode(port: number): string | null {
  const inodes = Array.from(new Set(readDefaultListeningSocketInodes(port, RESEND_UPSTREAM_HOST)));
  return inodes.length === 1 ? inodes[0] : null;
}

function parseNullDelimitedEnv(raw: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const pair of raw.split("\0")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      env[pair.slice(0, idx)] = pair.slice(idx + 1);
    }
  }
  return env;
}

/**
 * Authoritatively verifies the running upstream Express process listening on loopback
 * `targetPort` via Linux `/proc` socket-inode-to-PID resolution and in-memory environment
 * comparison (never logging or returning credentials/connection strings), plus HTTP launch-status check.
 */
async function defaultVerifyUpstreamApplication(params: {
  targetPort: number;
  expectedDatabaseUrl: string;
  expectedReplitDevDomain: string;
}): Promise<UpstreamVerificationResult> {
  // 1) Verify HTTP reachability and publicRegistrationOpen === false
  let reachable = false;
  let publicRegistrationOpen = true;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const response = await fetch(`http://${RESEND_UPSTREAM_HOST}:${params.targetPort}/api/launch-status`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (response.ok) {
      const data = (await response.json()) as { publicRegistrationOpen?: boolean };
      reachable = true;
      publicRegistrationOpen = data.publicRegistrationOpen !== false;
    }
  } catch {
    return {
      reachable: false,
      publicRegistrationOpen: true,
      upstreamDatabaseVerified: false,
      reason: "Upstream HTTP launch-status probe failed.",
    };
  }

  // 2) Kernel-level /proc inspection of the exact process owning the listening port
  const inode = findListeningSocketInode(params.targetPort);
  if (!inode) {
    return {
      reachable,
      publicRegistrationOpen,
      upstreamDatabaseVerified: false,
      reason: "Unable to resolve listening socket inode for upstream port.",
    };
  }

  let matchedPid: number | undefined;
  let upstreamEnv: Record<string, string | undefined> | null = null;
  let approvedApplicationProcess = false;
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const fds = readdirSync(`/proc/${entry}/fd`);
        for (const fd of fds) {
          try {
            if (readlinkSync(`/proc/${entry}/fd/${fd}`) === `socket:[${inode}]`) {
              matchedPid = Number(entry);
              upstreamEnv = parseNullDelimitedEnv(readFileSync(`/proc/${entry}/environ`, "utf8"));
              const cwd = readlinkSync(`/proc/${entry}/cwd`);
              const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
              const expectedCwd = fileURLToPath(new URL("../", import.meta.url));
              approvedApplicationProcess = resolve(cwd) === resolve(expectedCwd) &&
                argv.some(arg => arg === "server/index.ts" || arg === resolve(expectedCwd, "server/index.ts"));
              break;
            }
          } catch {
            // ignore inaccessible fd
          }
        }
        if (matchedPid !== undefined) break;
      } catch {
        // ignore inaccessible pid
      }
    }
  } catch {
    return {
      reachable,
      publicRegistrationOpen,
      upstreamDatabaseVerified: false,
      reason: "Unable to inspect /proc for upstream process verification.",
    };
  }

  if (matchedPid === undefined || !upstreamEnv) {
    return {
      reachable,
      publicRegistrationOpen,
      upstreamDatabaseVerified: false,
      reason: "Could not identify running upstream process owning loopback port.",
    };
  }

  // Validate upstream process environment & database target strictly in memory
  const upstreamDbValidation = validateDevelopmentDatabaseConfig({
    databaseUrl: upstreamEnv.DATABASE_URL,
    env: upstreamEnv,
  });

  let startTimeTicks: string | null = null;
  try {
    startTimeTicks = parseProcStatStartTime(readFileSync(`/proc/${matchedPid}/stat`, "utf8"));
  } catch {
    startTimeTicks = null;
  }

  const upstreamDatabaseVerified = Boolean(
    approvedApplicationProcess &&
      startTimeTicks !== null &&
      upstreamEnv.NODE_ENV === "development" &&
      isNonDeploymentIndicator(upstreamEnv.REPLIT_DEPLOYMENT) &&
      typeof upstreamEnv.REPLIT_DEV_DOMAIN === "string" &&
      upstreamEnv.REPLIT_DEV_DOMAIN.trim() === params.expectedReplitDevDomain &&
      upstreamEnv.EMAIL_DELIVERY_MODE?.trim().toLowerCase() === "suppressed" &&
      Boolean(upstreamEnv.RESEND_WEBHOOK_SECRET?.trim()) &&
      upstreamDbValidation.ok &&
      upstreamDbValidation.effectiveDatabaseUrl === params.expectedDatabaseUrl,
  );

  const upstreamIdentity: VerifiedUpstreamIdentity | undefined =
    upstreamDatabaseVerified && startTimeTicks
      ? {
          pid: matchedPid,
          startTimeTicks,
          socketInode: inode,
          listenHost: RESEND_UPSTREAM_HOST,
          listenPort: params.targetPort,
        }
      : undefined;

  return {
    reachable,
    publicRegistrationOpen,
    upstreamDatabaseVerified,
    upstreamPid: matchedPid,
    upstreamIdentity,
    reason: upstreamDatabaseVerified ? undefined : "Upstream process environment or DATABASE_URL did not match validated development target.",
  };
}

/**
 * Enforces the strict ordered safety sequence:
 * 2. Development environment & Replit workspace identity (zero DB calls if invalid)
 * 3. Static DATABASE_URL + PG* target validation (zero DB calls if invalid)
 * 4. Connected development database identity (`SELECT current_database() === 'heliumdb'`)
 * 5. Running upstream Express application identity & matching development database target
 * 6. Suppressed email delivery mode, production email lock, and webhook secret presence
 * 7. All four commercial launch flags false
 */
export async function loadAuthoritativeDevelopmentSafetySnapshot(
  deps: SafetyVerificationDeps = {},
  targetPort: number = RESEND_UPSTREAM_PORT,
): Promise<DevelopmentSafetySnapshot> {
  const env = deps.env ?? process.env;
  const onStage = deps.onStage;

  // Stage 2: Development environment & workspace identity BEFORE any database client or network call
  onStage?.("validate_env_and_workspace");
  const nodeEnv = env.NODE_ENV;
  const replitDeployment = env.REPLIT_DEPLOYMENT;
  const replitDevDomain = typeof env.REPLIT_DEV_DOMAIN === "string" ? env.REPLIT_DEV_DOMAIN.trim() : "";
  const replitDevDomainPresent = replitDevDomain.length > 0;

  if (nodeEnv !== "development" || !isNonDeploymentIndicator(replitDeployment) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.replit\.dev$/.test(replitDevDomain)) {
    return {
      nodeEnv,
      replitDeployment,
      replitDevDomainPresent,
      isDevelopmentEnv: false,
      developmentDatabaseTargetVerified: false,
      connectedDevelopmentDatabaseVerified: false,
      upstreamDevelopmentDatabaseVerified: false,
      deliveryMode: "unknown",
      productionDeliveryLocked: false,
      webhookSecretConfigured: false,
      launchFlagsAllFalse: false,
      localAppReachable: false,
      localAppPublicRegistrationOpen: true,
    };
  }

  // Stage 3: Static database target validation BEFORE instantiating any DB client
  onStage?.("validate_static_database_target");
  const staticDb = validateDevelopmentDatabaseConfig({
    databaseUrl: env.DATABASE_URL,
    env,
  });

  if (!staticDb.ok || !staticDb.effectiveDatabaseUrl) {
    return {
      nodeEnv,
      replitDeployment,
      replitDevDomainPresent,
      isDevelopmentEnv: true,
      developmentDatabaseTargetVerified: false,
      connectedDevelopmentDatabaseVerified: false,
      upstreamDevelopmentDatabaseVerified: false,
      deliveryMode: "unknown",
      productionDeliveryLocked: false,
      webhookSecretConfigured: false,
      launchFlagsAllFalse: false,
      localAppReachable: false,
      localAppPublicRegistrationOpen: true,
    };
  }

  // Stage 4: Connected development database identity using the EXACT validated connection string
  onStage?.("verify_connected_database");
  const verifyDb = deps.verifyConnectedDatabase ?? defaultVerifyConnectedDatabase;
  let connectedDevelopmentDatabaseVerified = false;
  let launchFlagsAllFalse = false;
  try {
    const dbCheck = await verifyDb(staticDb.effectiveDatabaseUrl);
    connectedDevelopmentDatabaseVerified = dbCheck.currentDatabase === APPROVED_DEV_DB_NAME;
    launchFlagsAllFalse = connectedDevelopmentDatabaseVerified && dbCheck.launchFlagsAllFalse === true;
  } catch {
    connectedDevelopmentDatabaseVerified = false;
    launchFlagsAllFalse = false;
  }

  if (!connectedDevelopmentDatabaseVerified) {
    return {
      nodeEnv,
      replitDeployment,
      replitDevDomainPresent,
      isDevelopmentEnv: true,
      developmentDatabaseTargetVerified: true,
      connectedDevelopmentDatabaseVerified: false,
      upstreamDevelopmentDatabaseVerified: false,
      deliveryMode: "unknown",
      productionDeliveryLocked: false,
      webhookSecretConfigured: false,
      launchFlagsAllFalse: false,
      localAppReachable: false,
      localAppPublicRegistrationOpen: true,
    };
  }

  // Stage 5: Verify running upstream application identity & matching development database target
  onStage?.("verify_upstream_application");
  const verifyUpstream = deps.verifyUpstreamApplication ?? defaultVerifyUpstreamApplication;
  const upstreamCheck = await verifyUpstream({
    targetPort,
    expectedDatabaseUrl: staticDb.effectiveDatabaseUrl,
    expectedReplitDevDomain: replitDevDomain,
  });
  if (upstreamCheck.upstreamDatabaseVerified !== true || upstreamCheck.reachable !== true ||
      upstreamCheck.publicRegistrationOpen !== false) {
    throw new Error("Running upstream application development identity could not be verified.");
  }

  // Stage 6: Email delivery mode, production lock, and webhook signing secret presence
  onStage?.("verify_email_safety");
  const readEmailConfig =
    deps.readEmailConfig ??
    (async () => {
      const { resolveEmailConfig } = await import("../server/notificationService");
      return resolveEmailConfig();
    });
  const cfg = await readEmailConfig();
  if (cfg.isDevelopmentEnv !== true || cfg.deliveryMode !== "suppressed" ||
      cfg.productionDeliveryLocked !== true || cfg.webhookSecretConfigured !== true) {
    throw new Error("Development email safety controls did not pass.");
  }
  onStage?.("verify_commercial_launch_flags");
  const verifyFlags = deps.verifyCommercialLaunchState ??
    (async (url: string) => (await defaultVerifyConnectedDatabase(url, true)).launchFlagsAllFalse);
  launchFlagsAllFalse = await verifyFlags(staticDb.effectiveDatabaseUrl) === true;

  return {
    nodeEnv,
    replitDeployment,
    replitDevDomainPresent,
    isDevelopmentEnv: cfg.isDevelopmentEnv,
    developmentDatabaseTargetVerified: true,
    connectedDevelopmentDatabaseVerified,
    upstreamDevelopmentDatabaseVerified: upstreamCheck.upstreamDatabaseVerified,
    deliveryMode: cfg.deliveryMode,
    productionDeliveryLocked: cfg.productionDeliveryLocked,
    webhookSecretConfigured: cfg.webhookSecretConfigured,
    launchFlagsAllFalse,
    localAppReachable: upstreamCheck.reachable,
    localAppPublicRegistrationOpen: upstreamCheck.publicRegistrationOpen,
  };
}

function defaultSpawnTunnel(
  command: string,
  args: readonly string[],
  spawnOptions?: SpawnTunnelOptions,
): ChildProcess {
  // Fixed executable and argument array; shell interpolation is explicitly disabled.
  return spawn(command, [...args], {
    shell: false,
    stdio: ["ignore", "inherit", "inherit"],
    ...(spawnOptions?.env ? { env: spawnOptions.env } : {}),
  });
}

export async function startResendWebhookTunnel(
  options: ResendTunnelLauncherOptions,
): Promise<ResendTunnelHandle> {
  const onStage = options.safetyDeps?.onStage;
  const parentEnv = options.env ?? options.safetyDeps?.env ?? process.env;

  // Stage 1: Explicit manual activation argument & explicit transport selection
  onStage?.("validate_manual_activation");
  const transport = parseTransportSelection(options.argv);
  const localOnly = options.localOnly ?? options.argv.includes(LOCAL_LIFECYCLE_CHECK_FLAG);
  const explicitlyActivated = options.argv.includes(MANUAL_ACTIVATION_FLAG);

  if (!localOnly && !explicitlyActivated) {
    throw new Error(
      `Manual activation required. Pass ${MANUAL_ACTIVATION_FLAG} to start the temporary development Resend webhook tunnel (or ${LOCAL_LIFECYCLE_CHECK_FLAG} for local-only lifecycle verification).`,
    );
  }

  // Validate ngrok credential presence up-front (never logging or echoing the token)
  let ngrokChildEnv: Record<string, string> | null = null;
  if (transport === "ngrok") {
    ngrokChildEnv = buildNgrokChildEnv(parentEnv);
  }

  const targetPort = options.targetPort ?? RESEND_UPSTREAM_PORT;
  let capturedUpstreamIdentity: VerifiedUpstreamIdentity | null = options.upstreamIdentity ?? null;

  const loadSnapshot =
    options.loadSafetySnapshot ??
    (async () => {
      const baseDeps = options.safetyDeps ?? {};
      const origVerifyUpstream = baseDeps.verifyUpstreamApplication ?? defaultVerifyUpstreamApplication;
      return loadAuthoritativeDevelopmentSafetySnapshot(
        {
          ...baseDeps,
          env: parentEnv,
          verifyUpstreamApplication: async (params) => {
            const res = await origVerifyUpstream(params);
            if (res.upstreamIdentity) {
              capturedUpstreamIdentity = res.upstreamIdentity;
            }
            return res;
          },
        },
        targetPort,
      );
    });
  const snapshot = await loadSnapshot();
  const safety: DevelopmentSafetyResult = evaluateDevelopmentGatewaySafety(snapshot);
  if (!safety.ok) {
    throw new Error(`Development isolation guard rejected startup: ${safety.reasons.join(" ")}`);
  }

  // Require positively captured upstream identity for operational launches
  const isOperationalMode = !options.loadSafetySnapshot && !options.safetyDeps?.verifyUpstreamApplication;
  if (isOperationalMode && !capturedUpstreamIdentity) {
    throw new Error("Continuous upstream process identity could not be captured.");
  }

  // Stage 8: Fixed gateway & upstream address validation
  onStage?.("validate_fixed_addresses");
  const maxLifetimeMs = Math.min(options.maxLifetimeMs ?? MAX_TUNNEL_LIFETIME_MS, MAX_TUNNEL_LIFETIME_MS);
  if (!Number.isFinite(maxLifetimeMs) || maxLifetimeMs <= 0) {
    throw new Error("Invalid maxLifetimeMs for Resend webhook tunnel.");
  }

  const childGraceMs = options.childGraceMs ?? CHILD_TERMINATION_GRACE_MS;
  const requestedPort = options.gatewayPort ?? RESEND_GATEWAY_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535 || requestedPort === RESEND_UPSTREAM_PORT) {
    throw new Error("Invalid gateway port; main application port 24997 cannot be selected.");
  }

  const procReader = options.procIdentityReader ?? defaultProcIdentityReader;
  const shouldEnforceContinuousIdentity = Boolean(capturedUpstreamIdentity) || isOperationalMode;

  let child: TunnelChildLike | null = null;
  let lifetimeTimer: NodeJS.Timeout | null = null;
  let identityMonitorTimer: NodeJS.Timeout | null = null;
  let isolatedNgrokConfig: IsolatedNgrokConfigHandle | null = null;
  let shuttingDown = false;
  let resolveDone!: (result: { reason: string; exitCode: number }) => void;
  const done = new Promise<{ reason: string; exitCode: number }>((resolve) => {
    resolveDone = resolve;
  });

  const server = createResendWebhookGateway({
    ...(options.gatewayOptions ?? {}),
    targetPort,
    verifyUpstreamIdentity: shouldEnforceContinuousIdentity
      ? () => {
          if (shuttingDown) return false;
          return verifyUpstreamIdentityContinuity(capturedUpstreamIdentity, procReader).ok;
        }
      : options.gatewayOptions?.verifyUpstreamIdentity,
    onUpstreamIdentityLost: (reason) => {
      options.gatewayOptions?.onUpstreamIdentityLost?.(reason);
      if (!shuttingDown) {
        void shutdown(reason || "upstream_identity_lost", 1);
      }
    },
  });

  const onSigInt = () => {
    void shutdown("sigint", 0);
  };
  const onSigTerm = () => {
    void shutdown("sigterm", 0);
  };

  async function terminateChild(proc: TunnelChildLike): Promise<void> {
    if (proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      let finished = false;
      let killTimer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };
      proc.on("exit", finish);
      proc.on("close", finish);
      try {
        proc.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(() => {
        if (!finished && proc.exitCode === null) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish();
        }
      }, childGraceMs);
    });
  }

  async function shutdown(reason: string, exitCode = 0): Promise<void> {
    if (shuttingDown) {
      await done;
      return;
    }
    shuttingDown = true;

    if (lifetimeTimer) {
      clearTimeout(lifetimeTimer);
      lifetimeTimer = null;
    }

    if (identityMonitorTimer) {
      clearInterval(identityMonitorTimer);
      identityMonitorTimer = null;
    }

    // Prevent any new upstream forwarding during shutdown
    server.tripFailClosed(reason);

    if (options.registerSignalHandlers !== false) {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    }

    const activeChild = child;
    if (activeChild) {
      await terminateChild(activeChild);
    }

    if (isolatedNgrokConfig) {
      isolatedNgrokConfig.cleanup();
      isolatedNgrokConfig = null;
    }

    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });

    options.onShutdown?.(reason);
    resolveDone({ reason, exitCode });
  }

  // Start maximum lifetime timer BEFORE binding / public tunnel allocation begins
  lifetimeTimer = setTimeout(() => {
    void shutdown("max_lifetime_expired", 0);
  }, maxLifetimeMs);

  // Stage 9: Bind restricted gateway exclusively to loopback 127.0.0.1 and fail closed on error/port collision
  onStage?.("bind_gateway");
  let boundPort: number;
  try {
    boundPort = await new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Gateway failed to resolve bound loopback port."));
          return;
        }
        resolve(addr.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, RESEND_GATEWAY_HOST);
    });
  } catch (err) {
    if (lifetimeTimer) {
      clearTimeout(lifetimeTimer);
      lifetimeTimer = null;
    }
    throw err;
  }

  // Shutdown tunnel if gateway fails or closes unexpectedly after binding
  server.on("error", () => {
    void shutdown("gateway_error", 1);
  });
  server.on("close", () => {
    if (!shuttingDown) {
      void shutdown("gateway_closed", 1);
    }
  });

  if (options.registerSignalHandlers !== false) {
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);
  }

  // Start periodic upstream identity continuity monitor (every ~2s)
  if (shouldEnforceContinuousIdentity) {
    const pollMs = options.upstreamIdentityPollMs ?? UPSTREAM_IDENTITY_POLL_INTERVAL_MS;
    identityMonitorTimer = setInterval(() => {
      if (shuttingDown) return;
      const check = verifyUpstreamIdentityContinuity(capturedUpstreamIdentity, procReader);
      if (!check.ok) {
        server.tripFailClosed("upstream_identity_lost");
        void shutdown("upstream_identity_lost", 1);
      }
    }, pollMs);
    if (typeof identityMonitorTimer.unref === "function") {
      identityMonitorTimer.unref();
    }
  }

  // Stage 10: Spawn selected tunnel binary ONLY after gateway is listening (never in local-only mode)
  if (!localOnly) {
    const spawner = options.spawnTunnel ?? defaultSpawnTunnel;
    if (transport === "ngrok") {
      onStage?.("spawn_ngrok");
      const cfgFactory = options.createNgrokConfig ?? createIsolatedNgrokConfig;
      isolatedNgrokConfig = cfgFactory();
      const args = buildNgrokArgs(boundPort, isolatedNgrokConfig.configPath);
      child = spawner(APPROVED_NGROK_BINARY_PATH, args, {
        shell: false,
        env: ngrokChildEnv ?? buildNgrokChildEnv(parentEnv),
      });
    } else {
      onStage?.("spawn_cloudflared");
      const args = buildCloudflaredArgs(boundPort);
      child = spawner("cloudflared", args, { shell: false });
    }

    child.on("error", () => {
      void shutdown("child_error", 1);
    });
    child.on("exit", (code: number | null) => {
      if (!shuttingDown) {
        void shutdown("child_exit", code === 0 ? 0 : 1);
      }
    });
  }

  options.onReady?.({ host: RESEND_GATEWAY_HOST, port: boundPort, transport, server, child });

  return {
    host: RESEND_GATEWAY_HOST,
    port: boundPort,
    transport,
    server,
    child,
    upstreamIdentity: capturedUpstreamIdentity,
    shutdown: (reason: string) => shutdown(reason, 0),
    done,
  };
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const localOnly = argv.includes(LOCAL_LIFECYCLE_CHECK_FLAG);
  try {
    const handle = await startResendWebhookTunnel({
      argv,
      registerSignalHandlers: true,
      onReady: ({ host, port, transport, child }) => {
        console.info(
          `[ResendWebhookGateway] Listening on http://${host}:${port} -> http://${RESEND_UPSTREAM_HOST}:${RESEND_UPSTREAM_PORT}/api/webhooks/resend (transport: ${transport}, max lifetime: 15m, tunnel spawned: ${Boolean(child)}).`,
        );
      },
      onShutdown: (reason) => {
        console.info(`[ResendWebhookGateway] Shut down cleanly (reason=${reason}).`);
      },
    });
    if (localOnly) await handle.shutdown("local_lifecycle_check_passed");
    const result = await handle.done;
    process.exitCode = result.exitCode;
  } catch {
    // Low-level client/process failures can contain infrastructure or credential
    // details. The pure safety evaluator supplies sanitized diagnostic reasons
    // to explicit read-only verification callers instead.
    console.error("[ResendWebhookGateway] Startup refused: development safety verification or gateway startup failed.");
    process.exitCode = 1;
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  void runCli();
}
