import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  APPROVED_DEV_DB_NAME,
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
  type ResendWebhookGatewayOptions,
} from "../server/resendWebhookGateway";

export const MANUAL_ACTIVATION_FLAG = "--activate-dev-resend-tunnel" as const;
export const LOCAL_LIFECYCLE_CHECK_FLAG = "--local-lifecycle-check" as const;
export const MAX_TUNNEL_LIFETIME_MS = 15 * 60 * 1000; // 15 minutes hard cap
export const CHILD_TERMINATION_GRACE_MS = 3_000;

export function buildCloudflaredArgs(gatewayPort: number = RESEND_GATEWAY_PORT): readonly string[] {
  return [
    "tunnel",
    "--url",
    `http://${RESEND_GATEWAY_HOST}:${gatewayPort}`,
    "--protocol",
    "http2",
    "--no-autoupdate",
  ] as const;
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

export interface UpstreamVerificationResult {
  reachable: boolean;
  publicRegistrationOpen: boolean;
  upstreamDatabaseVerified: boolean;
  upstreamPid?: number;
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

export interface ResendTunnelLauncherOptions {
  argv: string[];
  gatewayPort?: number;
  targetPort?: number;
  maxLifetimeMs?: number;
  childGraceMs?: number;
  gatewayOptions?: ResendWebhookGatewayOptions;
  /** Test-only direct snapshot override or step-level dependency injection. */
  loadSafetySnapshot?: () => Promise<DevelopmentSafetySnapshot>;
  safetyDeps?: SafetyVerificationDeps;
  /** Injectable spawner for isolated lifecycle tests (never uses shell interpolation). */
  spawnTunnel?: (command: string, args: readonly string[]) => TunnelChildLike;
  /** When true, runs local lifecycle verification without spawning cloudflared. */
  localOnly?: boolean;
  /** Optional hook invoked once the gateway is bound and tunnel startup begins. */
  onReady?: (info: { host: string; port: number; server: Server; child: TunnelChildLike | null }) => void;
  /** Optional hook invoked when shutdown finishes. */
  onShutdown?: (reason: string) => void;
  /** Register process SIGINT/SIGTERM listeners (default true in CLI, false in unit tests). */
  registerSignalHandlers?: boolean;
}

export interface ResendTunnelHandle {
  host: string;
  port: number;
  server: Server;
  child: TunnelChildLike | null;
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

function findListeningSocketInode(port: number): string | null {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  for (const procPath of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      const lines = readFileSync(procPath, "utf8").split("\n").slice(1);
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        const localAddr = cols[1];
        const state = cols[3];
        const inode = cols[9];
        if (state === "0A" && localAddr.endsWith(`:${portHex}`) && inode && inode !== "0") {
          return inode;
        }
      }
    } catch {
      // ignore missing proc table variant
    }
  }
  return null;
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

  const upstreamDatabaseVerified = Boolean(
    approvedApplicationProcess &&
      upstreamEnv.NODE_ENV === "development" &&
      isNonDeploymentIndicator(upstreamEnv.REPLIT_DEPLOYMENT) &&
      typeof upstreamEnv.REPLIT_DEV_DOMAIN === "string" &&
      upstreamEnv.REPLIT_DEV_DOMAIN.trim() === params.expectedReplitDevDomain &&
      upstreamEnv.EMAIL_DELIVERY_MODE?.trim().toLowerCase() === "suppressed" &&
      Boolean(upstreamEnv.RESEND_WEBHOOK_SECRET?.trim()) &&
      upstreamDbValidation.ok &&
      upstreamDbValidation.effectiveDatabaseUrl === params.expectedDatabaseUrl,
  );

  return {
    reachable,
    publicRegistrationOpen,
    upstreamDatabaseVerified,
    upstreamPid: matchedPid,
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

function defaultSpawnCloudflared(command: string, args: readonly string[]): ChildProcess {
  // Fixed executable and argument array; shell interpolation is explicitly disabled.
  return spawn(command, [...args], {
    shell: false,
    stdio: ["ignore", "inherit", "inherit"],
  });
}

export async function startResendWebhookTunnel(
  options: ResendTunnelLauncherOptions,
): Promise<ResendTunnelHandle> {
  const onStage = options.safetyDeps?.onStage;

  // Stage 1: Explicit manual activation argument
  onStage?.("validate_manual_activation");
  const localOnly = options.localOnly ?? options.argv.includes(LOCAL_LIFECYCLE_CHECK_FLAG);
  const explicitlyActivated = options.argv.includes(MANUAL_ACTIVATION_FLAG);

  if (!localOnly && !explicitlyActivated) {
    throw new Error(
      `Manual activation required. Pass ${MANUAL_ACTIVATION_FLAG} to start the temporary development Resend webhook tunnel (or ${LOCAL_LIFECYCLE_CHECK_FLAG} for local-only lifecycle verification).`,
    );
  }

  const targetPort = options.targetPort ?? RESEND_UPSTREAM_PORT;
  const loadSnapshot =
    options.loadSafetySnapshot ?? (() => loadAuthoritativeDevelopmentSafetySnapshot(options.safetyDeps, targetPort));
  const snapshot = await loadSnapshot();
  const safety: DevelopmentSafetyResult = evaluateDevelopmentGatewaySafety(snapshot);
  if (!safety.ok) {
    throw new Error(`Development isolation guard rejected startup: ${safety.reasons.join(" ")}`);
  }

  // Stage 8: Fixed gateway & upstream address validation
  onStage?.("validate_fixed_addresses");
  const maxLifetimeMs = Math.min(options.maxLifetimeMs ?? MAX_TUNNEL_LIFETIME_MS, MAX_TUNNEL_LIFETIME_MS);
  if (!Number.isFinite(maxLifetimeMs) || maxLifetimeMs <= 0) {
    throw new Error("Invalid maxLifetimeMs for Resend webhook tunnel.");
  }

  const childGraceMs = options.childGraceMs ?? CHILD_TERMINATION_GRACE_MS;
  const requestedPort = options.gatewayPort ?? RESEND_GATEWAY_PORT;

  const server = createResendWebhookGateway({
    ...(options.gatewayOptions ?? {}),
    targetPort,
  });

  let child: TunnelChildLike | null = null;
  let lifetimeTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  let resolveDone!: (result: { reason: string; exitCode: number }) => void;
  const done = new Promise<{ reason: string; exitCode: number }>((resolve) => {
    resolveDone = resolve;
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

    if (options.registerSignalHandlers !== false) {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    }

    const activeChild = child;
    if (activeChild) {
      await terminateChild(activeChild);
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

  // Stage 10: Spawn cloudflared ONLY after gateway is listening (never in local-only mode)
  if (!localOnly) {
    onStage?.("spawn_cloudflared");
    const spawner = options.spawnTunnel ?? defaultSpawnCloudflared;
    const args = buildCloudflaredArgs(boundPort);
    child = spawner("cloudflared", args);

    child.on("error", () => {
      void shutdown("child_error", 1);
    });
    child.on("exit", (code: number | null) => {
      if (!shuttingDown) {
        void shutdown("child_exit", code === 0 ? 0 : 1);
      }
    });
  }

  options.onReady?.({ host: RESEND_GATEWAY_HOST, port: boundPort, server, child });

  return {
    host: RESEND_GATEWAY_HOST,
    port: boundPort,
    server,
    child,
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
      onReady: ({ host, port, child }) => {
        console.info(
          `[ResendWebhookGateway] Listening on http://${host}:${port} -> http://${RESEND_UPSTREAM_HOST}:${RESEND_UPSTREAM_PORT}/api/webhooks/resend (max lifetime: 15m, tunnel spawned: ${Boolean(child)}).`,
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
