import { spawn, type ChildProcess } from "node:child_process";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import {
  createResendWebhookGateway,
  evaluateDevelopmentGatewaySafety,
  RESEND_GATEWAY_HOST,
  RESEND_GATEWAY_PORT,
  RESEND_UPSTREAM_HOST,
  RESEND_UPSTREAM_PORT,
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

export interface ResendTunnelLauncherOptions {
  argv: string[];
  gatewayPort?: number;
  targetPort?: number;
  maxLifetimeMs?: number;
  childGraceMs?: number;
  gatewayOptions?: ResendWebhookGatewayOptions;
  /** Read-only safety snapshot provider; operational mode queries real dev environment/DB. */
  loadSafetySnapshot?: () => Promise<DevelopmentSafetySnapshot>;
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
 * Authoritative read-only safety check used by operational CLI execution.
 * Reuses existing read-only notification config, development DB launch flags,
 * and local Express health check without writing to any database or modifying state.
 */
export async function loadAuthoritativeDevelopmentSafetySnapshot(): Promise<DevelopmentSafetySnapshot> {
  const { resolveEmailConfig } = await import("../server/notificationService");
  const { pool } = await import("../server/db");

  const cfg = resolveEmailConfig();
  const databaseConfigured = Boolean(process.env.DATABASE_URL?.trim());

  let launchFlagsAllFalse = false;
  if (databaseConfigured) {
    try {
      const { rows } = await pool.query(
        `SELECT public_registration_open, customer_checkout_enabled, live_billing_enabled, production_enforcement_enabled
         FROM billing_launch_state
         LIMIT 1`,
      );
      const row = rows[0];
      launchFlagsAllFalse = Boolean(
        row &&
          row.public_registration_open === false &&
          row.customer_checkout_enabled === false &&
          row.live_billing_enabled === false &&
          row.production_enforcement_enabled === false,
      );
    } catch {
      launchFlagsAllFalse = false;
    }
  }

  let localAppReachable = false;
  let localAppPublicRegistrationOpen = true;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const response = await fetch(`http://${RESEND_UPSTREAM_HOST}:${RESEND_UPSTREAM_PORT}/api/launch-status`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (response.ok) {
      const data = (await response.json()) as { publicRegistrationOpen?: boolean };
      localAppReachable = true;
      localAppPublicRegistrationOpen = data.publicRegistrationOpen !== false;
    }
  } catch {
    localAppReachable = false;
    localAppPublicRegistrationOpen = true;
  }

  return {
    nodeEnv: process.env.NODE_ENV,
    replitDeployment: process.env.REPLIT_DEPLOYMENT,
    isDevelopmentEnv: cfg.isDevelopmentEnv,
    deliveryMode: cfg.deliveryMode,
    productionDeliveryLocked: cfg.productionDeliveryLocked,
    webhookSecretConfigured: cfg.webhookSecretConfigured,
    databaseConfigured,
    launchFlagsAllFalse,
    localAppReachable,
    localAppPublicRegistrationOpen,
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
  const localOnly = options.localOnly ?? options.argv.includes(LOCAL_LIFECYCLE_CHECK_FLAG);
  const explicitlyActivated = options.argv.includes(MANUAL_ACTIVATION_FLAG);

  if (!localOnly && !explicitlyActivated) {
    throw new Error(
      `Manual activation required. Pass ${MANUAL_ACTIVATION_FLAG} to start the temporary development Resend webhook tunnel (or ${LOCAL_LIFECYCLE_CHECK_FLAG} for local-only lifecycle verification).`,
    );
  }

  const loadSnapshot = options.loadSafetySnapshot ?? loadAuthoritativeDevelopmentSafetySnapshot;
  const safety: DevelopmentSafetyResult = evaluateDevelopmentGatewaySafety(await loadSnapshot());
  if (!safety.ok) {
    throw new Error(`Development isolation guard rejected startup: ${safety.reasons.join(" ")}`);
  }

  const maxLifetimeMs = Math.min(options.maxLifetimeMs ?? MAX_TUNNEL_LIFETIME_MS, MAX_TUNNEL_LIFETIME_MS);
  if (!Number.isFinite(maxLifetimeMs) || maxLifetimeMs <= 0) {
    throw new Error("Invalid maxLifetimeMs for Resend webhook tunnel.");
  }

  const childGraceMs = options.childGraceMs ?? CHILD_TERMINATION_GRACE_MS;
  const requestedPort = options.gatewayPort ?? RESEND_GATEWAY_PORT;
  const targetPort = options.targetPort ?? RESEND_UPSTREAM_PORT;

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

  // Start maximum lifetime timer BEFORE public tunnel allocation begins
  lifetimeTimer = setTimeout(() => {
    void shutdown("max_lifetime_expired", 0);
  }, maxLifetimeMs);

  // Bind restricted gateway exclusively to loopback 127.0.0.1 and fail closed on error/port collision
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

  // Spawn cloudflared ONLY after gateway is listening (never in local-only mode)
  if (!localOnly) {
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
  try {
    const handle = await startResendWebhookTunnel({
      argv: process.argv.slice(2),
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
    const result = await handle.done;
    process.exitCode = result.exitCode;
  } catch (err: any) {
    console.error(`[ResendWebhookGateway] Startup refused: ${err?.message ?? "Unknown error"}`);
    process.exitCode = 1;
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  void runCli();
}
