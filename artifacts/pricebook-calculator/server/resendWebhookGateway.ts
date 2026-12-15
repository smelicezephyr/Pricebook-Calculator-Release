import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

export const RESEND_WEBHOOK_PATH = "/api/webhooks/resend" as const;
export const RESEND_GATEWAY_HOST = "127.0.0.1" as const;
export const RESEND_GATEWAY_PORT = 24999 as const;
export const RESEND_UPSTREAM_HOST = "127.0.0.1" as const;
export const RESEND_UPSTREAM_PORT = 24997 as const;

export const APPROVED_NGROK_HOSTNAME = "dose-grill-nanometer.ngrok-free.dev" as const;
export const APPROVED_NGROK_PUBLIC_URL = `https://${APPROVED_NGROK_HOSTNAME}` as const;

export type ResendTunnelTransport = "cloudflare" | "ngrok";

export const RESEND_GATEWAY_MAX_BODY_BYTES = 100_000 as const;
export const RESEND_GATEWAY_MAX_HEADER_BYTES = 16_384 as const;
export const RESEND_GATEWAY_REQUEST_TIMEOUT_MS = 15_000 as const;
export const RESEND_GATEWAY_HEADERS_TIMEOUT_MS = 10_000 as const;
export const RESEND_GATEWAY_UPSTREAM_TIMEOUT_MS = 10_000 as const;
export const RESEND_GATEWAY_MAX_CONCURRENT_BUFFERED = 16 as const;
export const RESEND_GATEWAY_MAX_CONCURRENT_UPSTREAM = 16 as const;
export const RESEND_GATEWAY_RATE_LIMIT_MAX = 60 as const;
export const RESEND_GATEWAY_RATE_LIMIT_WINDOW_MS = 60_000 as const;

export const APPROVED_DEV_DB_HOSTNAME = "helium" as const;
export const APPROVED_DEV_DB_NAME = "heliumdb" as const;
export const APPROVED_DEV_DB_PORT = "5432" as const;

const SUPPORTED_PG_PROTOCOLS = new Set(["postgresql:", "postgres:"]);
const ALLOWED_DEV_DB_QUERY_PARAMS = new Set(["sslmode"]);
const ALLOWED_SSL_MODES = new Set(["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]);
const FORBIDDEN_PG_OVERRIDE_ENV_VARS = [
  "PGHOSTADDR",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGOPTIONS",
  "PGPASSFILE",
] as const;

const MAX_SVIX_ID_BYTES = 256;
const MAX_SVIX_TIMESTAMP_BYTES = 64;
const MAX_SVIX_SIGNATURE_BYTES = 4096;
const MAX_CONTENT_TYPE_BYTES = 256;

export interface StaticDatabaseValidationResult {
  ok: boolean;
  reasons: string[];
  /** Present only when ok === true; callers must pass this exact string to the DB client. */
  effectiveDatabaseUrl?: string;
  sanitizedTarget?: {
    protocol: string;
    hostname: string;
    port: string;
    database: string;
  };
}

/**
 * Deterministic, zero-network validation of the effective PostgreSQL target.
 * Must run BEFORE any database client is instantiated or any network connection is opened.
 * Never includes credentials, passwords, or raw connection strings in error reasons.
 */
export function validateDevelopmentDatabaseConfig(params: {
  databaseUrl: string | undefined;
  env?: Record<string, string | undefined>;
}): StaticDatabaseValidationResult {
  const reasons: string[] = [];
  const rawUrl = params.databaseUrl;

  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { ok: false, reasons: ["DATABASE_URL is missing or empty."] };
  }

  const trimmed = rawUrl.trim();
  if (rawUrl !== trimmed) {
    reasons.push("DATABASE_URL contains ambiguous leading or trailing whitespace.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reasons: ["DATABASE_URL could not be parsed as a valid URL."] };
  }

  if (!SUPPORTED_PG_PROTOCOLS.has(parsed.protocol)) {
    reasons.push("DATABASE_URL must use an approved PostgreSQL protocol (postgresql: or postgres:).");
  }

  // Reject multi-host libpq connection strings (e.g. helium,evil.example.com)
  const authoritySection = trimmed.slice(parsed.protocol.length + 2).split(/[/?#]/)[0] ?? "";
  const hostPortPart = authoritySection.includes("@")
    ? authoritySection.slice(authoritySection.lastIndexOf("@") + 1)
    : authoritySection;
  if (hostPortPart.includes(",")) {
    reasons.push("Ambiguous multi-host DATABASE_URL authority is rejected.");
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (normalizedHost !== APPROVED_DEV_DB_HOSTNAME) {
    reasons.push(
      `DATABASE_URL hostname does not exactly match the approved internal development host ('${APPROVED_DEV_DB_HOSTNAME}').`,
    );
  }

  if (parsed.port !== "" && parsed.port !== APPROVED_DEV_DB_PORT) {
    reasons.push(`DATABASE_URL port must be default or '${APPROVED_DEV_DB_PORT}'.`);
  }

  const rawPathname = parsed.pathname;
  if (rawPathname !== `/${APPROVED_DEV_DB_NAME}`) {
    reasons.push(`DATABASE_URL database pathname must be exactly '/${APPROVED_DEV_DB_NAME}'.`);
  }

  if (parsed.hash && parsed.hash.length > 0) {
    reasons.push("DATABASE_URL must not contain a URL fragment.");
  }

  const queryKeys = new Set<string>();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!ALLOWED_DEV_DB_QUERY_PARAMS.has(key) || queryKeys.has(key)) {
      reasons.push("Unsupported or ambiguous DATABASE_URL query parameters rejected.");
    } else if (key === "sslmode" && !ALLOWED_SSL_MODES.has(value)) {
      reasons.push("Unsupported sslmode value in DATABASE_URL.");
    }
    queryKeys.add(key);
  }

  // Check PG* environment overrides so no ambient libpq variable can diverge from the validated URL
  const env = params.env ?? {};
  if (env.PGHOST !== undefined && env.PGHOST !== "" && env.PGHOST !== APPROVED_DEV_DB_HOSTNAME) {
    reasons.push(`PGHOST override does not match approved development host ('${APPROVED_DEV_DB_HOSTNAME}').`);
  }
  if (env.PGDATABASE !== undefined && env.PGDATABASE !== "" && env.PGDATABASE !== APPROVED_DEV_DB_NAME) {
    reasons.push(`PGDATABASE override does not match approved development database ('${APPROVED_DEV_DB_NAME}').`);
  }
  if (env.PGPORT !== undefined && env.PGPORT !== "" && env.PGPORT !== APPROVED_DEV_DB_PORT) {
    reasons.push(`PGPORT override does not match approved development port ('${APPROVED_DEV_DB_PORT}').`);
  }
  for (const forbidden of FORBIDDEN_PG_OVERRIDE_ENV_VARS) {
    const val = env[forbidden];
    if (typeof val === "string" && val.trim().length > 0) {
      reasons.push(`Unsupported PostgreSQL connection override environment variable '${forbidden}' is set.`);
    }
  }
  const approvedPgEnv = new Set(["PGHOST", "PGDATABASE", "PGPORT", "PGUSER", "PGPASSWORD"]);
  for (const key of Object.keys(env)) {
    if (key.startsWith("PG") && !approvedPgEnv.has(key) && env[key]) {
      reasons.push("Unsupported PostgreSQL environment connection configuration is set.");
    }
  }

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }

  return {
    ok: true,
    reasons: [],
    effectiveDatabaseUrl: trimmed,
    sanitizedTarget: {
      protocol: parsed.protocol,
      hostname: normalizedHost,
      port: parsed.port || APPROVED_DEV_DB_PORT,
      database: APPROVED_DEV_DB_NAME,
    },
  };
}

export function isNonDeploymentIndicator(replitDeployment: string | undefined): boolean {
  if (replitDeployment === undefined) return true;
  const normalized = replitDeployment.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
}

export interface ResendWebhookGatewayOptions {
  targetPort?: number;
  maxBodyBytes?: number;
  maxHeaderBytes?: number;
  requestTimeoutMs?: number;
  headersTimeoutMs?: number;
  upstreamTimeoutMs?: number;
  maxConcurrentBuffered?: number;
  maxConcurrentUpstream?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  /**
   * Synchronous per-forwarding safety gate executed immediately before every
   * upstream HTTP connection attempt. Returning false permanently trips the
   * gateway into a fail-closed state (HTTP 503, zero new upstream requests).
   */
  verifyUpstreamIdentity?: () => boolean;
  /**
   * Invoked once when the gateway enters its fail-closed state due to upstream
   * identity loss so the launcher can immediately shut down the tunnel agent.
   */
  onUpstreamIdentityLost?: (reason: string) => void;
}

export interface ResendWebhookGatewayServer extends Server {
  tripFailClosed: (reason?: string) => void;
  isFailClosed: () => boolean;
}

export interface DevelopmentSafetySnapshot {
  nodeEnv: string | undefined;
  replitDeployment: string | undefined;
  replitDevDomainPresent: boolean;
  isDevelopmentEnv: boolean;
  developmentDatabaseTargetVerified: boolean;
  connectedDevelopmentDatabaseVerified: boolean;
  upstreamDevelopmentDatabaseVerified: boolean;
  deliveryMode: string;
  productionDeliveryLocked: boolean;
  webhookSecretConfigured: boolean;
  launchFlagsAllFalse: boolean;
  localAppReachable: boolean;
  localAppPublicRegistrationOpen: boolean;
}

export interface DevelopmentSafetyResult {
  ok: boolean;
  reasons: string[];
}

/**
 * Pure, fail-closed validation of development isolation invariants.
 * Missing, undefined, ambiguous, or false verification fields ALWAYS fail closed.
 * Operational callers must populate this snapshot from authoritative read-only checks.
 */
export function evaluateDevelopmentGatewaySafety(
  snapshot: Partial<DevelopmentSafetySnapshot> | DevelopmentSafetySnapshot,
): DevelopmentSafetyResult {
  const reasons: string[] = [];

  if (snapshot.nodeEnv !== "development") {
    reasons.push("NODE_ENV must be explicitly set to 'development'.");
  }
  if (!isNonDeploymentIndicator(snapshot.replitDeployment)) {
    reasons.push("Refusing to activate development webhook gateway in a deployed or ambiguous deployment runtime.");
  }
  if (snapshot.replitDevDomainPresent !== true) {
    reasons.push("REPLIT_DEV_DOMAIN workspace identity is missing or blank.");
  }
  if (snapshot.isDevelopmentEnv !== true) {
    reasons.push("Authoritative email configuration does not report development environment.");
  }
  if (snapshot.developmentDatabaseTargetVerified !== true) {
    reasons.push("Static development database target validation did not pass.");
  }
  if (snapshot.connectedDevelopmentDatabaseVerified !== true) {
    reasons.push("Connected PostgreSQL database identity ('heliumdb') was not positively verified.");
  }
  if (snapshot.upstreamDevelopmentDatabaseVerified !== true) {
    reasons.push("Running upstream Express application database isolation was not positively verified.");
  }
  if (snapshot.deliveryMode !== "suppressed") {
    reasons.push(
      `EMAIL_DELIVERY_MODE must be 'suppressed' before tunnel activation (observed '${snapshot.deliveryMode ?? "undefined"}').`,
    );
  }
  if (snapshot.productionDeliveryLocked !== true) {
    reasons.push("Production email delivery lock is not active.");
  }
  if (snapshot.webhookSecretConfigured !== true) {
    reasons.push("RESEND_WEBHOOK_SECRET is not configured.");
  }
  if (snapshot.launchFlagsAllFalse !== true) {
    reasons.push("All four billing_launch_state commercial launch flags must be false.");
  }
  if (snapshot.localAppReachable !== true) {
    reasons.push(`Local development application is not reachable on http://${RESEND_UPSTREAM_HOST}:${RESEND_UPSTREAM_PORT}.`);
  }
  if (snapshot.localAppPublicRegistrationOpen !== false) {
    reasons.push("Local development application does not confirm publicRegistrationOpen=false.");
  }

  return { ok: reasons.length === 0, reasons };
}

function sendJsonError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify({ message });
  res.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

interface ParsedRequiredHeaders {
  ok: true;
  svixId: string;
  svixTimestamp: string;
  svixSignature: string;
  contentType: string;
  declaredContentLength: number | null;
}

interface ParsedHeaderFailure {
  ok: false;
  statusCode: number;
  message: string;
}

function isSupportedJsonContentType(rawContentType: string): boolean {
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType);
}

/**
 * Inspect raw incoming header occurrences without Node's automatic merging so
 * duplicate Svix authentication headers are rejected while legitimate multi-signature
 * single-header values (space-separated v1,... tokens) remain intact.
 */
function inspectAndValidateHeaders(
  req: IncomingMessage,
  maxBodyBytes: number,
): ParsedRequiredHeaders | ParsedHeaderFailure {
  const rawHeaders = req.rawHeaders ?? [];
  const occurrences = new Map<string, string[]>();

  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]?.toLowerCase() ?? "";
    const value = rawHeaders[i + 1] ?? "";
    const list = occurrences.get(name);
    if (list) {
      list.push(value);
    } else {
      occurrences.set(name, [value]);
    }
  }

  // Reject any Content-Encoding (no decompression or transformation allowed)
  if ((occurrences.get("content-encoding")?.length ?? 0) > 0) {
    return { ok: false, statusCode: 415, message: "Unsupported Content-Encoding." };
  }

  // Validate Content-Type (single occurrence, JSON media type)
  const contentTypes = occurrences.get("content-type") ?? [];
  if (contentTypes.length === 0) {
    return { ok: false, statusCode: 415, message: "Unsupported Content-Type; application/json required." };
  }
  if (contentTypes.length > 1) {
    return { ok: false, statusCode: 400, message: "Duplicate Content-Type header rejected." };
  }
  const contentType = contentTypes[0];
  if (Buffer.byteLength(contentType, "utf8") > MAX_CONTENT_TYPE_BYTES || !isSupportedJsonContentType(contentType)) {
    return { ok: false, statusCode: 415, message: "Unsupported Content-Type; application/json required." };
  }

  // Validate Svix authentication headers: each must appear exactly once and fit reasonable bounds
  const requiredSvix: Array<{ name: string; maxBytes: number }> = [
    { name: "svix-id", maxBytes: MAX_SVIX_ID_BYTES },
    { name: "svix-timestamp", maxBytes: MAX_SVIX_TIMESTAMP_BYTES },
    { name: "svix-signature", maxBytes: MAX_SVIX_SIGNATURE_BYTES },
  ];

  const svixValues: Record<string, string> = {};
  for (const spec of requiredSvix) {
    const vals = occurrences.get(spec.name) ?? [];
    if (vals.length === 0 || vals[0].trim().length === 0) {
      return { ok: false, statusCode: 401, message: "Missing required Svix signature headers." };
    }
    if (vals.length > 1) {
      return { ok: false, statusCode: 400, message: `Ambiguous duplicate ${spec.name} header rejected.` };
    }
    if (Buffer.byteLength(vals[0], "utf8") > spec.maxBytes) {
      return { ok: false, statusCode: 400, message: `Header ${spec.name} exceeds maximum allowed length.` };
    }
    svixValues[spec.name] = vals[0];
  }

  // Validate declared Content-Length (independent of actual received-byte enforcement)
  const contentLengths = occurrences.get("content-length") ?? [];
  if (contentLengths.length > 1) {
    return { ok: false, statusCode: 400, message: "Duplicate Content-Length header rejected." };
  }

  let declaredContentLength: number | null = null;
  if (contentLengths.length === 1) {
    const rawLen = contentLengths[0].trim();
    if (!/^\d+$/.test(rawLen)) {
      return { ok: false, statusCode: 400, message: "Invalid Content-Length header." };
    }
    const parsedLen = Number(rawLen);
    if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
      return { ok: false, statusCode: 400, message: "Invalid Content-Length header." };
    }
    if (parsedLen > maxBodyBytes) {
      return { ok: false, statusCode: 413, message: `Webhook payload exceeds ${maxBodyBytes}-byte limit.` };
    }
    declaredContentLength = parsedLen;
  }

  return {
    ok: true,
    svixId: svixValues["svix-id"],
    svixTimestamp: svixValues["svix-timestamp"],
    svixSignature: svixValues["svix-signature"],
    contentType,
    declaredContentLength,
  };
}

/**
 * Development-only, route-restricted loopback HTTP gateway for Resend webhooks.
 *
 * Security guarantees:
 * - Accepts ONLY exact raw request target `POST /api/webhooks/resend` (no normalization/decoding).
 * - Buffers raw bytes strictly up to 100,000 bytes before initiating any upstream request.
 * - Preserves raw bytes and exact `svix-id`, `svix-timestamp`, `svix-signature`, `content-type` values.
 * - Strips cookies, Authorization, Host, proxy/forwarding, and hop-by-hop headers.
 * - Fails closed: never retries upstream POSTs, maps upstream 3xx/errors to 502 and timeouts to 504.
 */
export function createResendWebhookGateway(options: ResendWebhookGatewayOptions = {}): ResendWebhookGatewayServer {
  const targetPort = options.targetPort ?? RESEND_UPSTREAM_PORT;
  const maxBodyBytes = options.maxBodyBytes ?? RESEND_GATEWAY_MAX_BODY_BYTES;
  const maxHeaderBytes = options.maxHeaderBytes ?? RESEND_GATEWAY_MAX_HEADER_BYTES;
  const requestTimeoutMs = options.requestTimeoutMs ?? RESEND_GATEWAY_REQUEST_TIMEOUT_MS;
  const headersTimeoutMs = options.headersTimeoutMs ?? RESEND_GATEWAY_HEADERS_TIMEOUT_MS;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? RESEND_GATEWAY_UPSTREAM_TIMEOUT_MS;
  const maxConcurrentBuffered = options.maxConcurrentBuffered ?? RESEND_GATEWAY_MAX_CONCURRENT_BUFFERED;
  const maxConcurrentUpstream = options.maxConcurrentUpstream ?? RESEND_GATEWAY_MAX_CONCURRENT_UPSTREAM;
  const rateLimitMax = options.rateLimitMax ?? RESEND_GATEWAY_RATE_LIMIT_MAX;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? RESEND_GATEWAY_RATE_LIMIT_WINDOW_MS;
  const nowFn = options.now ?? (() => Date.now());
  const verifyUpstreamIdentity = options.verifyUpstreamIdentity;
  const onUpstreamIdentityLost = options.onUpstreamIdentityLost;

  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error("Invalid loopback target port for Resend webhook gateway.");
  }

  let inFlightBuffered = 0;
  let inFlightUpstream = 0;
  let failClosed = false;
  const activeUpstreamRequests = new Set<ClientRequest>();
  const recentRequestTimestamps: number[] = [];

  function tripFailClosed(reason = "upstream_identity_lost"): void {
    if (failClosed) return;
    failClosed = true;
    for (const activeReq of Array.from(activeUpstreamRequests)) {
      try {
        activeReq.destroy(new Error("Upstream identity verification lost."));
      } catch {
        // ignore already-destroyed socket
      }
    }
    activeUpstreamRequests.clear();
    onUpstreamIdentityLost?.(reason);
  }

  function checkUpstreamIdentityOrFailClosed(): boolean {
    if (failClosed) return false;
    if (!verifyUpstreamIdentity) return true;
    let verified = false;
    try {
      verified = verifyUpstreamIdentity() === true;
    } catch {
      verified = false;
    }
    if (!verified) {
      tripFailClosed("upstream_identity_lost");
      return false;
    }
    return true;
  }

  function checkRateLimit(): boolean {
    const now = nowFn();
    const cutoff = now - rateLimitWindowMs;
    while (recentRequestTimestamps.length > 0 && recentRequestTimestamps[0] <= cutoff) {
      recentRequestTimestamps.shift();
    }
    if (recentRequestTimestamps.length >= rateLimitMax) {
      return false;
    }
    recentRequestTimestamps.push(now);
    return true;
  }

  const server = createServer({ maxHeaderSize: maxHeaderBytes }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");

    // 1) Exact raw request-target equality before any decoding or normalization
    if (req.url !== RESEND_WEBHOOK_PATH) {
      sendJsonError(res, 404, "Not Found.");
      req.resume();
      return;
    }

    // 2) Exact HTTP method enforcement on the authorized path
    if (req.method !== "POST") {
      sendJsonError(res, 405, "Method Not Allowed.", { allow: "POST" });
      req.resume();
      return;
    }

    // 2b) Fail-closed state check: never buffer or forward once upstream identity is lost
    if (failClosed) {
      sendJsonError(res, 503, "Webhook gateway is fail-closed; upstream identity unavailable.");
      req.resume();
      return;
    }

    // 3) Process-wide rate limit (never keyed off untrusted client forwarding headers)
    if (!checkRateLimit()) {
      sendJsonError(res, 429, "Too Many Requests.", {
        "retry-after": String(Math.max(1, Math.ceil(rateLimitWindowMs / 1000))),
      });
      req.resume();
      return;
    }

    // 4) Header inspection & strict allowlist validation before reading body
    const headerCheck = inspectAndValidateHeaders(req, maxBodyBytes);
    if (!headerCheck.ok) {
      sendJsonError(res, headerCheck.statusCode, headerCheck.message);
      req.resume();
      return;
    }

    // 5) Bound concurrent buffered requests to prevent aggregate memory exhaustion
    if (inFlightBuffered >= maxConcurrentBuffered) {
      sendJsonError(res, 503, "Gateway busy; please retry.");
      req.resume();
      return;
    }

    inFlightBuffered += 1;
    let bufferSlotReleased = false;
    const releaseBufferSlot = () => {
      if (!bufferSlotReleased) {
        bufferSlotReleased = true;
        inFlightBuffered = Math.max(0, inFlightBuffered - 1);
      }
    };

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let rejected = false;

    req.on("data", (chunk: Buffer | string) => {
      if (rejected) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        rejected = true;
        chunks.length = 0;
        releaseBufferSlot();
        sendJsonError(res, 413, `Webhook payload exceeds ${maxBodyBytes}-byte limit.`);
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("aborted", () => {
      rejected = true;
      chunks.length = 0;
      releaseBufferSlot();
    });

    req.on("error", () => {
      rejected = true;
      chunks.length = 0;
      releaseBufferSlot();
      sendJsonError(res, 400, "Malformed webhook request.");
    });

    req.on("end", () => {
      if (rejected) return;
      if (!req.complete) {
        chunks.length = 0;
        releaseBufferSlot();
        sendJsonError(res, 400, "Incomplete webhook request body.");
        return;
      }
      if (headerCheck.declaredContentLength !== null && totalBytes !== headerCheck.declaredContentLength) {
        chunks.length = 0;
        releaseBufferSlot();
        sendJsonError(res, 400, "Content-Length mismatch.");
        return;
      }

      const rawBody = Buffer.concat(chunks, totalBytes);
      chunks.length = 0;

      // Mandatory per-forwarding upstream identity gate immediately before TCP connect
      if (!checkUpstreamIdentityOrFailClosed()) {
        releaseBufferSlot();
        sendJsonError(res, 503, "Upstream identity verification failed; forwarding disabled.");
        return;
      }

      // Bound concurrent upstream requests
      if (inFlightUpstream >= maxConcurrentUpstream) {
        releaseBufferSlot();
        sendJsonError(res, 503, "Upstream concurrency limit reached; please retry.");
        return;
      }

      inFlightUpstream += 1;
      let upstreamSlotReleased = false;
      let upstreamRef: ClientRequest | null = null;
      const releaseUpstreamSlot = () => {
        if (upstreamRef) {
          activeUpstreamRequests.delete(upstreamRef);
        }
        if (!upstreamSlotReleased) {
          upstreamSlotReleased = true;
          inFlightUpstream = Math.max(0, inFlightUpstream - 1);
        }
        releaseBufferSlot();
      };

      let settled = false;
      const upstream = httpRequest(
        {
          hostname: RESEND_UPSTREAM_HOST,
          port: targetPort,
          path: RESEND_WEBHOOK_PATH,
          method: "POST",
          agent: false,
          timeout: upstreamTimeoutMs,
          headers: {
            "content-type": headerCheck.contentType,
            "content-length": String(rawBody.length),
            "svix-id": headerCheck.svixId,
            "svix-timestamp": headerCheck.svixTimestamp,
            "svix-signature": headerCheck.svixSignature,
            connection: "close",
          },
        },
        (upstreamRes) => {
          const upstreamStatus = upstreamRes.statusCode ?? 502;

          // Never forward upstream 3xx redirects to the public caller
          if (upstreamStatus >= 300 && upstreamStatus < 400) {
            settled = true;
            upstreamRes.resume();
            releaseUpstreamSlot();
            sendJsonError(res, 502, "Upstream redirect rejected by webhook gateway.");
            return;
          }

          const responseChunks: Buffer[] = [];
          let responseBytes = 0;
          const MAX_UPSTREAM_RESPONSE_BYTES = 65_536;

          upstreamRes.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (responseBytes + buf.length <= MAX_UPSTREAM_RESPONSE_BYTES) {
              responseChunks.push(buf);
              responseBytes += buf.length;
            }
          });

          upstreamRes.on("end", () => {
            if (settled) return;
            settled = true;
            releaseUpstreamSlot();
            const responseBody = Buffer.concat(responseChunks, responseBytes);
            const upstreamContentType = upstreamRes.headers["content-type"];
            const safeHeaders: Record<string, string> = {
              "cache-control": "no-store",
              "content-length": String(responseBody.length),
            };
            if (typeof upstreamContentType === "string" && upstreamContentType.length <= MAX_CONTENT_TYPE_BYTES) {
              safeHeaders["content-type"] = upstreamContentType;
            }
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(upstreamStatus, safeHeaders);
              res.end(responseBody);
            }
          });

          upstreamRes.on("error", () => {
            if (settled) return;
            settled = true;
            releaseUpstreamSlot();
            sendJsonError(res, 502, "Upstream webhook response error.");
          });
        },
      );

      upstreamRef = upstream;
      activeUpstreamRequests.add(upstream);

      upstream.on("timeout", () => {
        if (settled) return;
        settled = true;
        upstream.destroy();
        releaseUpstreamSlot();
        sendJsonError(res, 504, "Upstream webhook handler timed out.");
      });

      upstream.on("error", () => {
        if (settled) return;
        settled = true;
        releaseUpstreamSlot();
        if (failClosed) {
          sendJsonError(res, 503, "Upstream identity lost; forwarding aborted.");
          return;
        }
        sendJsonError(res, 502, "Upstream webhook handler unavailable.");
      });

      upstream.end(rawBody);
    });
  });

  // Explicitly reject HTTP CONNECT (proxy tunneling) and protocol upgrades (WebSockets)
  server.on("connect", (_req: IncomingMessage, socket: Socket) => {
    socket.write("HTTP/1.1 405 Method Not Allowed\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.on("upgrade", (_req: IncomingMessage, socket: Socket) => {
    socket.write("HTTP/1.1 405 Method Not Allowed\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.on("clientError", (err: NodeJS.ErrnoException, socket: Socket) => {
    if (!socket.writable) return;
    if (err.code === "HPE_HEADER_OVERFLOW") {
      socket.end("HTTP/1.1 431 Request Header Fields Too Large\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n");
      return;
    }
    socket.end("HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n");
  });

  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = headersTimeoutMs;
  server.keepAliveTimeout = 5_000;

  const gatewayServer = server as ResendWebhookGatewayServer;
  gatewayServer.tripFailClosed = tripFailClosed;
  gatewayServer.isFailClosed = () => failClosed;

  return gatewayServer;
}
