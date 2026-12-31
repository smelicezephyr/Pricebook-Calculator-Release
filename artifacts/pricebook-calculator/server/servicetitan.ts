import type { Tenant } from "@shared/schema";
import { createHash } from "node:crypto";
import { parseRetryAfterMs, withRetry } from "./pushQueue";
import { resolveDevSyntheticServiceTitanUrls } from "./devSyntheticServiceTitan";
import { assertExternalServiceAllowed } from "./testDbGuard";

const nativeFetch = globalThis.fetch;

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

interface PricebookCategory {
  id: number;
  name: string;
  active: boolean;
  parentId?: number | null;
  subcategories?: PricebookCategory[];
  level?: number;
  categoryType?: string;
  position?: number;   // Primary ST sort field (confirmed from API responses)
  displayOrder?: number;
  sortOrder?: number;
  apiOrder?: number; // Sibling index stamped from the ST API's return order (fallback)
  [key: string]: any; // Allow additional fields from API
}

interface PricebookService {
  id: number;
  name?: string;
  displayName?: string;
  code: string;
  description?: string;
  price?: number;
  memberPrice?: number;
  addOnPrice?: number;
  cost?: number; // Estimated Labor Cost field in ServiceTitan (read-only)
  hours?: number; // Hours field in ServiceTitan
  active: boolean;
  categoryId?: number;
  categories?: Array<{ id: number; name?: string }>;
  warranty?: { duration?: number; description?: string | null };
  serviceMaterials?: Array<{
    skuId: number;
    quantity: number;
  }>;
  serviceEquipment?: Array<{
    skuId: number;
    quantity: number;
  }>;
  materials?: Array<{
    id: number;
    name: string;
    cost: number;
    quantity: number;
  }>;
  equipment?: Array<{
    id: number;
    name: string;
    cost: number;
    quantity: number;
  }>;
}

interface PricebookVendorSubAccount {
  id?: number;
  cost?: number;
  accountName?: string;
}

interface PricebookVendor {
  id?: number;
  vendorName?: string;
  cost?: number;
  primarySubAccount?: PricebookVendorSubAccount;
}

interface PricebookMaterial {
  id: number;
  name: string;
  code: string;
  cost: number;
  price: number;
  active: boolean;
  categoryId?: number;
  primaryVendor?: PricebookVendor;
}

interface PricebookEquipment {
  id: number;
  name: string;
  code: string;
  cost: number;
  price: number;
  active: boolean;
  categoryId?: number;
  primaryVendor?: PricebookVendor;
  // Linked materials on the equipment catalog item (returned when expand=materials is used)
  equipmentMaterials?: Array<{ skuId: number; quantity: number }>;
  materials?: Array<{ id: number; name?: string; cost: number; quantity: number }>;
}

export type ServiceTitanOperation =
  | "auth"
  | "categories"
  | "services"
  | "materials"
  | "equipment"
  | "getService"
  | "getMaterial"
  | "updateService"
  | "updateMaterial"
  | "updateEquipment"
  | "createService"
  | "glAccounts"
  | "technicians"
  | "uploadImage"
  | "other";

export interface ServiceTitanMetricsSnapshot {
  apiRequestsByOperation: Record<string, number>;
  retryCount: number;
  rateLimitCount: number;
  tokenRefreshCount: number;
}

export class ServiceTitanMetricsCollector {
  private counts: Record<string, number> = {};
  retryCount = 0;
  rateLimitCount = 0;
  tokenRefreshCount = 0;

  recordRequest(op: ServiceTitanOperation): void {
    this.counts[op] = (this.counts[op] ?? 0) + 1;
  }

  recordRetry(isRateLimited: boolean): void {
    this.retryCount++;
    if (isRateLimited) {
      this.rateLimitCount++;
    }
  }

  recordRateLimit(): void {
    this.rateLimitCount++;
  }

  recordTokenRefresh(): void {
    this.tokenRefreshCount++;
  }

  snapshot(): ServiceTitanMetricsSnapshot {
    return {
      apiRequestsByOperation: { ...this.counts },
      retryCount: this.retryCount,
      rateLimitCount: this.rateLimitCount,
      tokenRefreshCount: this.tokenRefreshCount,
    };
  }
}

export interface ServiceTitanAPIOptions {
  environment?: string;
  baseUrl?: string;
  authUrl?: string;
  requestTimeoutMs?: number;
  authTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  metrics?: ServiceTitanMetricsCollector;
  signal?: AbortSignal;
  /** Asked immediately before every send of a write, the first included, after sign-in. A reason means it is not sent. */
  beforeWrite?: (resend: boolean) => Promise<{ message: string } | null>;
  /** Once any write on this client has an unknown outcome, no other write leaves it. */
  stopAfterUnknownWrite?: boolean;
}

/**
 * What a failed write is known to have done, carried on its error as `writeOutcome`. A write that returns was
 * applied. Separate from whether a failure looks temporary: that never shows a change was not made.
 */
export type WriteOutcome = "not_dispatched" | "rejected" | "unknown";

/** Answers that show the request was refused. Every other failure after sending, 409 and 429 included, is unknown. */
const DEFINITE_REJECTIONS = new Set([400, 401, 403, 404, 405, 413, 415, 422]);

/** A whole number of cents, or null. */
function toCents(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Math.abs(value * 100 - cents) < 1e-6 ? cents : null;
}

export class ServiceTitanAmbiguousWriteError extends Error {
  readonly ambiguous = true;
  readonly retryable = false;
  readonly status?: number;

  readonly writeOutcome = "unknown";

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ServiceTitanAmbiguousWriteError";
    this.status = status;
  }
}

// Workspace-, tenant-, environment-, and credential-scoped token cache.
// Never indexed by tenant.id alone; credential rotation or environment change
// produces a distinct SHA-256 cache key immediately.
const tokenCache: Map<string, { token: string; expiresAt: number }> = new Map();

// Single-flight map prevents concurrent token refresh storms when multiple
// in-flight requests observe an expired token or HTTP 401 simultaneously.
const inFlightTokenRequests: Map<string, Promise<string>> = new Map();

export function clearServiceTitanTokenCache(): void {
  tokenCache.clear();
  inFlightTokenRequests.clear();
}

export function getServiceTitanTokenCacheStats(): { cachedKeys: number; inFlightRefreshes: number } {
  return {
    cachedKeys: tokenCache.size,
    inFlightRefreshes: inFlightTokenRequests.size,
  };
}

const serviceTitanFieldLabels: Record<string, string> = {
  account: "General ledger account",
  categories: "Category",
  code: "Code",
  description: "Description",
  displayname: "Name",
  hours: "Labor hours",
  price: "Price",
  warranty: "Warranty",
};

function formatServiceTitanValidationErrors(errors: unknown): string | null {
  if (!errors || typeof errors !== "object" || Array.isArray(errors)) {
    return null;
  }

  const issues = Object.entries(errors)
    .flatMap(([field, messages]) => {
      const normalizedField = field.toLowerCase();
      const label = serviceTitanFieldLabels[normalizedField]
        ?? field.replace(/([A-Z])/g, " $1").replace(/^./, (char) => char.toUpperCase());

      return (Array.isArray(messages) ? messages : [messages]).flatMap((message) => {
        const detail = String(message)
          .replace(/\s*Path\s+['"].*$/i, "")
          .trim();

        // ServiceTitan adds this generic wrapper error whenever a required
        // property is missing; the field-specific error below is actionable.
        if (normalizedField === "request" && /request field is required/i.test(detail)) {
          return [];
        }

        if (/required property|field is required/i.test(detail)) {
          return [`${label} is required.`];
        }

        return [`${label}: ${detail}`];
      });
    });

  const uniqueIssues = [...new Set(issues)];
  if (uniqueIssues.length === 0) {
    return null;
  }

  const heading = uniqueIssues.length === 1
    ? "Please fix this before trying again:"
    : "Please fix these before trying again:";
  return `${heading} ${uniqueIssues.join(" ")}`;
}

function buildFriendlyApiError(status: number, errorText: string): string {
  let friendlyMessage = `ServiceTitan API error (${status})`;
  try {
    const errorJson = JSON.parse(errorText);
    const validationMessage = formatServiceTitanValidationErrors(errorJson.errors);
    if (validationMessage) {
      friendlyMessage = validationMessage;
    } else if (errorJson.title) {
      friendlyMessage = errorJson.title;
    } else if (errorJson.RawException) {
      const rawEx = errorJson.RawException;
      const match = rawEx.match(/^([^\.]+\.?\s*)/);
      friendlyMessage = match ? match[1].trim() : rawEx.substring(0, 200);
    } else if (errorJson.message) {
      friendlyMessage = errorJson.message;
    } else if (errorJson.detail) {
      friendlyMessage = errorJson.detail;
    }
    if (!validationMessage && errorJson.errors && typeof errorJson.errors === "object") {
      const fieldErrors = Object.entries(errorJson.errors)
        .map(([field, msgs]) => `${field}: ${Array.isArray(msgs) ? msgs.join(", ") : msgs}`)
        .join("; ");
      if (fieldErrors) {
        friendlyMessage += ` - ${fieldErrors}`;
      }
    }
  } catch {
    if (errorText.length > 300) {
      friendlyMessage += `: ${errorText.substring(0, 300)}...`;
    } else if (errorText.length > 0) {
      friendlyMessage += `: ${errorText}`;
    }
  }
  return friendlyMessage;
}

function combineAbortSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
  wasTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    wasTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

export interface ServiceTitanDestination {
  environment: "production" | "integration" | "synthetic";
  apiBaseUrl: string;
  authUrl: string;
}

/**
 * The ServiceTitan endpoint requests for a connection go to. No connection stores an environment of its own:
 * every one is production, except the local synthetic test connection in an isolated development process.
 */
export function resolveServiceTitanDestination(tenant: { tenantId: string; clientId: string }): ServiceTitanDestination {
  const synthetic = resolveDevSyntheticServiceTitanUrls(tenant.tenantId, tenant.clientId);
  return synthetic
    ? { environment: "synthetic", apiBaseUrl: synthetic.baseUrl, authUrl: synthetic.authUrl }
    : { environment: "production", apiBaseUrl: "https://api.servicetitan.io", authUrl: "https://auth.servicetitan.io/connect/token" };
}

export class IncompleteCatalogError extends Error {
  readonly name = "IncompleteCatalogError";
}

export class ServiceTitanAPI {
  private tenant: Tenant;
  private environment: string;
  private baseUrl: string;
  private authUrl: string;
  private requestTimeoutMs: number;
  private authTimeoutMs: number;
  private maxRetries: number;
  private retryBaseDelayMs: number;
  private metrics?: ServiceTitanMetricsCollector;
  private signal?: AbortSignal;
  private beforeWrite?: ServiceTitanAPIOptions["beforeWrite"];
  private stopAfterUnknownWrite: boolean;
  private hasUnknownWrite = false;
  private fetchImpl?: typeof fetch;

  constructor(tenant: Tenant, options: ServiceTitanAPIOptions & { fetchImpl?: typeof fetch } = {}) {
    this.tenant = tenant;
    this.environment = options.environment ?? (process.env.NODE_ENV || "development");
    const devSynthetic = (!options.baseUrl && !options.authUrl)
      ? resolveDevSyntheticServiceTitanUrls(tenant.tenantId, tenant.clientId)
      : null;
    this.baseUrl = options.baseUrl ?? devSynthetic?.baseUrl ?? "https://api.servicetitan.io";
    this.authUrl = options.authUrl ?? devSynthetic?.authUrl ?? "https://auth.servicetitan.io/connect/token";
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.authTimeoutMs = options.authTimeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1000;
    this.metrics = options.metrics;
    this.signal = options.signal;
    this.beforeWrite = options.beforeWrite;
    this.stopAfterUnknownWrite = options.stopAfterUnknownWrite ?? false;
    this.fetchImpl = options.fetchImpl;
  }

  private resolveTransportFetch(targetUrl: string): typeof fetch {
    if (this.fetchImpl) {
      return this.fetchImpl;
    }
    if (globalThis.fetch !== nativeFetch) {
      return globalThis.fetch;
    }
    const hostname = new URL(targetUrl).hostname.toLowerCase();
    const isLoopback = hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost";
    if (!isLoopback) {
      assertExternalServiceAllowed("servicetitan_write");
    }
    return nativeFetch;
  }

  getTokenCacheKey(): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          this.tenant.workspaceId ?? null,
          this.tenant.id,
          this.tenant.tenantId,
          this.environment,
          this.baseUrl,
          this.authUrl,
          this.tenant.clientId,
          this.tenant.clientSecret,
          this.tenant.appKey,
        ]),
      )
      .digest("hex");
  }

  private invalidateCachedToken(cacheKey: string, failedToken: string): void {
    const current = tokenCache.get(cacheKey);
    if (current && current.token === failedToken) {
      tokenCache.delete(cacheKey);
    }
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const cacheKey = this.getTokenCacheKey();
    if (!forceRefresh) {
      const cached = tokenCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.token;
      }
    }

    // Deduplicate concurrent token fetches for the exact same credential/environment scope
    const existingInFlight = inFlightTokenRequests.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const refreshPromise = (async () => {
      const data = await withRetry(
        async () => {
          this.metrics?.recordRequest("auth");
          const { signal, cleanup, wasTimeout } = combineAbortSignals(this.authTimeoutMs, this.signal);
          try {
            const transportFetch = this.resolveTransportFetch(this.authUrl);
            const response = await transportFetch(this.authUrl, {
              method: "POST",
              signal,
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({
                grant_type: "client_credentials",
                client_id: this.tenant.clientId,
                client_secret: this.tenant.clientSecret,
              }),
            });

            if (!response.ok) {
              // Do not log raw response bodies that could echo credentials or auth parameters
              const err: any = new Error(`Failed to authenticate with ServiceTitan (HTTP ${response.status}).`);
              err.status = response.status;
              err.retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
              if (response.status === 400 || response.status === 401 || response.status === 403) {
                err.retryable = false;
              }
              throw err;
            }

            return (await response.json()) as TokenResponse;
          } catch (error: any) {
            if (error?.name === "AbortError") {
              if (wasTimeout()) {
                const err: any = new Error(`ServiceTitan auth timeout after ${Math.round(this.authTimeoutMs / 1000)}s`);
                err.name = "TimeoutError";
                throw err;
              }
              error.retryable = false;
              throw error;
            }
            throw error;
          } finally {
            cleanup();
          }
        },
        {
          maxRetries: this.maxRetries,
          baseDelayMs: this.retryBaseDelayMs,
          signal: this.signal,
          onRetry: ({ isRateLimited }) => this.metrics?.recordRetry(isRateLimited),
        },
      );

      const ttlSeconds = Math.max(30, (Number(data.expires_in) || 900) - 60);
      const expiresAt = Date.now() + ttlSeconds * 1000;

      if (tokenCache.size > 1000) tokenCache.clear();
      tokenCache.set(cacheKey, {
        token: data.access_token,
        expiresAt,
      });
      this.metrics?.recordTokenRefresh();
      return data.access_token;
    })();

    inFlightTokenRequests.set(cacheKey, refreshPromise);
    try {
      return await refreshPromise;
    } finally {
      if (inFlightTokenRequests.get(cacheKey) === refreshPromise) {
        inFlightTokenRequests.delete(cacheKey);
      }
    }
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    meta: {
      operation?: ServiceTitanOperation;
      idempotent?: boolean;
      maxRetries?: number;
      /** For writes: whether a success answer shows that this change was made. */
      confirm?: (answer: any) => boolean;
    } = {},
  ): Promise<T> {
    const operation = meta.operation ?? "other";
    const method = (options.method ?? "GET").toUpperCase();
    const requestUrl = `${this.baseUrl}${endpoint}`;
    const transportFetch = this.resolveTransportFetch(requestUrl);
    const isIdempotent = meta.idempotent ?? (method !== "POST");
    const isWrite = method !== "GET";
    // Only reads are retried. Repeating a write that may have applied could overwrite a later edit.
    const effectiveMaxRetries = isWrite ? 0 : (meta.maxRetries ?? this.maxRetries);
    const cacheKey = this.getTokenCacheKey();
    let refreshedTokenOnce = false;

    let attempts = 0;
    let sends = 0;
    let unrejected = 0; // Sends the provider has not definitely rejected.
    let timer: ReturnType<typeof combineAbortSignals> | undefined;
    const halted = () => this.stopAfterUnknownWrite && this.hasUnknownWrite
      ? { message: "An earlier update has an unknown outcome." } : null;
    // The only place a request leaves this method, so no resend path can skip the check on writes.
    const send = async (token: string) => {
      if (isWrite) {
        const stop = halted()
          ?? (await this.beforeWrite?.(sends > 0))
          // Again with nothing awaited before the request leaves.
          ?? halted()
          ?? (this.signal?.aborted ? { message: "The operation was cancelled." } : null);
        if (stop) {
          const err: any = new Error(`${sends > 0 ? "Not sent again" : "Not sent"}. ${stop.message}`);
          err.retryable = false;
          err.stoppedBeforeSend = true;
          throw err;
        }
      }
      // Timed from here, so that waiting on the checks above is not counted against the request.
      timer?.cleanup();
      timer = combineAbortSignals(this.requestTimeoutMs, this.signal);
      sends++;
      unrejected++;
      this.metrics?.recordRequest(operation);
      const response = await transportFetch(requestUrl, {
        ...options,
        signal: timer.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "ST-App-Key": this.tenant.appKey,
          "Content-Type": "application/json",
          ...options.headers,
        },
      });
      if (DEFINITE_REJECTIONS.has(response.status)) unrejected--;
      else if (isWrite && !response.ok) this.hasUnknownWrite = true;
      return response;
    };
    return withRetry(
      async () => {
        attempts++;
        const token = await this.getAccessToken();

        try {
          let response = await send(token);

          // Bounded single OAuth token refresh on HTTP 401 with single-flight deduplication
          if (response.status === 401 && !refreshedTokenOnce) {
            refreshedTokenOnce = true;
            this.invalidateCachedToken(cacheKey, token);
            response = await send(await this.getAccessToken());
          }

          if (!response.ok) {
            const errorText = await response.text();
            const friendlyMessage = buildFriendlyApiError(response.status, errorText);
            const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));

            console.error(`[ServiceTitan] API error ${response.status} on ${operation} (${endpoint})`);

            if (!isIdempotent && (response.status >= 500 || response.status === 408)) {
              throw new ServiceTitanAmbiguousWriteError(
                `Ambiguous non-idempotent write response (${response.status}): ${friendlyMessage}`,
                response.status,
              );
            }

            const err: any = new Error(friendlyMessage);
            err.status = response.status;
            err.retryAfterMs = retryAfterMs;
            if (response.status === 401 || response.status === 403 || response.status === 400 || response.status === 404 || response.status === 422) {
              err.retryable = false;
            }
            if (response.status === 502 || response.status === 504 || response.status === 408) {
              err.ambiguous = true;
            }
            throw err;
          }

          const answer = await response.json();
          if (meta.confirm && !meta.confirm(answer)) {
            throw Object.assign(new Error("ServiceTitan's answer did not confirm the change."), { retryable: false });
          }
          return answer as T;
        } catch (error: any) {
          if (error instanceof ServiceTitanAmbiguousWriteError) {
            throw error;
          }
          if (error?.name === "AbortError") {
            if (timer?.wasTimeout()) {
              const timeoutMsg = `ServiceTitan API timeout after ${Math.round(this.requestTimeoutMs / 1000)}s: ${endpoint}`;
              if (!isIdempotent) {
                throw new ServiceTitanAmbiguousWriteError(timeoutMsg);
              }
              const err: any = new Error(timeoutMsg);
              err.name = "TimeoutError";
              err.ambiguous = true;
              throw err;
            }
            error.retryable = false;
            throw error;
          }
          if (error?.message === "fetch failed" && error?.cause) {
            const causeDetail = [error.cause.code, error.cause.message].filter(Boolean).join(": ");
            const msg = causeDetail ? `fetch failed (${causeDetail})` : "fetch failed";
            if (!isIdempotent) {
              throw new ServiceTitanAmbiguousWriteError(`Ambiguous write network failure: ${msg}`);
            }
            const wrapped: any = new Error(msg);
            wrapped.cause = error.cause;
            wrapped.ambiguous = true;
            throw wrapped;
          }
          throw error;
        } finally {
          timer?.cleanup();
        }
      },
      {
        maxRetries: effectiveMaxRetries,
        baseDelayMs: this.retryBaseDelayMs,
        signal: this.signal,
        onRetry: ({ isRateLimited }) => this.metrics?.recordRetry(isRateLimited),
      },
    ).catch((error: any) => {
      if (isWrite && error && typeof error === "object") {
        const outcome: WriteOutcome = sends === 0 ? "not_dispatched" : unrejected === 0 ? "rejected" : "unknown";
        if (outcome === "unknown") this.hasUnknownWrite = true;
        error.writeOutcome = outcome;
        error.ambiguous = outcome === "unknown";
        error.notApplied = outcome !== "unknown";
      }
      throw error;
    });
  }

  async testConnection(): Promise<void> {
    await this.getAccessToken();
  }

  /**
   * Every page of a catalog that prices or scope depend on. Anything that leaves completeness in doubt fails the
   * whole load: a partial catalog is never returned.
   */
  private async fetchAllPages<T extends { id: number }>(
    label: string,
    operation: ServiceTitanOperation,
    maxPages: number,
    path: string,
    onPage?: (items: T[], page: number, total: number) => void,
  ): Promise<T[]> {
    const all: T[] = [];
    const seen = new Map<number, { page: number; item: T }>();
    let received = 0;
    const incomplete = (why: string) =>
      new IncompleteCatalogError(`The ${label} catalog could not be loaded completely (${why}). No prices were changed.`);

    for (let page = 1; ; page++) {
      const response = await this.request<{ data: T[]; page?: number; hasMore: boolean; totalCount?: number | null }>(
        `/pricebook/v2/tenant/${this.tenant.tenantId}/${path}page=${page}`,
        {},
        { operation, idempotent: true },
      );
      if (!response || !Array.isArray(response.data)) throw incomplete("a page had no list of records");
      if (typeof response.hasMore !== "boolean") throw incomplete("a page did not say whether more follow");
      if (response.page != null && response.page !== page) throw incomplete("a different page was returned than the one asked for");

      const items: T[] = [];
      for (const item of response.data) {
        if (!Number.isSafeInteger(item?.id) || item.id <= 0) throw incomplete("a record had no identifier");
        const earlier = seen.get(item.id);
        if (!earlier) {
          seen.set(item.id, { page, item });
          items.push(item);
        } else if (earlier.page !== page || JSON.stringify(earlier.item) !== JSON.stringify(item)) {
          // A record that moved between pages means another may have moved past unread.
          throw incomplete("records repeated, so others may have been skipped");
        }
      }
      all.push(...items);
      received += response.data.length;
      onPage?.(items, page, all.length);

      if (!response.hasMore) {
        if (typeof response.totalCount === "number" && response.totalCount > 0 && response.totalCount !== received) {
          throw incomplete(`${response.totalCount} records expected, ${received} received`);
        }
        return all;
      }
      if (response.data.length === 0) throw incomplete("an empty page said more follow");
      if (page >= maxPages) throw incomplete(`there are more than ${maxPages} pages`);
    }
  }

  async getCategories(): Promise<PricebookCategory[]> {
    const allCategories: PricebookCategory[] = [];
    await this.fetchAllPages<PricebookCategory>("category", "categories", 50, "categories?pageSize=500&", (items, page) => {
      console.log(`[ServiceTitan] Page ${page}: fetched ${items.length} categories`);
      let topLevelOrder = 0;
      for (const category of items) {
        if (category.active === false) continue;
        if (category.categoryType && category.categoryType !== "Services") continue;
        allCategories.push({ ...category, apiOrder: topLevelOrder++ });
        this.flattenSubcategories(category, allCategories);
      }
    });
    console.log(`[ServiceTitan] Total categories (including subcategories): ${allCategories.length}`);
    return allCategories;
  }

  private flattenSubcategories(category: PricebookCategory, result: PricebookCategory[]): void {
    if (category.subcategories && Array.isArray(category.subcategories)) {
      let siblingOrder = 0;
      for (const sub of category.subcategories) {
        if (sub.active === false) continue;
        if (sub.categoryType && sub.categoryType !== "Services") continue;
        const withParent: PricebookCategory = {
          ...sub,
          parentId: category.id,
          active: true,
          apiOrder: siblingOrder++,
        };
        result.push(withParent);
        this.flattenSubcategories(withParent, result);
      }
    }
  }

  async getServices(
    categoryId?: number,
    onProgress?: (page: number, count: number) => void,
  ): Promise<PricebookService[]> {
    return this.fetchAllPages<PricebookService>(
      "service", "services", 200,
      `services?pageSize=500&expand=materials,equipment&${categoryId ? `categoryId=${categoryId}&` : ""}`,
      (_items, page, total) => onProgress?.(page, total),
    );
  }

  async getServiceById(serviceId: number): Promise<any> {
    const url = `/pricebook/v2/tenant/${this.tenant.tenantId}/services/${serviceId}`;
    return this.request<any>(url, {}, { operation: "getService", idempotent: true });
  }

  async getMaterialById(materialId: number): Promise<any> {
    const url = `/pricebook/v2/tenant/${this.tenant.tenantId}/materials/${materialId}`;
    return this.request<any>(url, {}, { operation: "getMaterial", idempotent: true });
  }

  async getMaterials(onProgress?: (page: number, count: number) => void): Promise<PricebookMaterial[]> {
    return this.fetchAllPages<PricebookMaterial>("material", "materials", 100, "materials?pageSize=500&",
      (_items, page, total) => onProgress?.(page, total));
  }

  async getEquipment(onProgress?: (page: number, count: number) => void): Promise<PricebookEquipment[]> {
    return this.fetchAllPages<PricebookEquipment>("equipment", "equipment", 100, "equipment?pageSize=500&expand=materials&",
      (_items, page, total) => onProgress?.(page, total));
  }

  async updateService(
    serviceId: number,
    updates: { price?: number; memberPrice?: number },
  ): Promise<PricebookService> {
    // Only forward explicitly authorized writable pricing fields; never write read-only 'cost'.
    const safeUpdates: { price?: number; memberPrice?: number } = {};
    const sent: Array<["price" | "memberPrice", number]> = [];
    for (const field of ["price", "memberPrice"] as const) {
      const value = updates[field];
      if (value === undefined) continue;
      const cents = toCents(value);
      if (cents === null) {
        throw Object.assign(new Error(`Not sent. ${field} is not an amount in whole cents.`), { writeOutcome: "not_dispatched", notApplied: true });
      }
      safeUpdates[field] = value;
      sent.push([field, cents]);
    }
    if (sent.length === 0) {
      throw new Error("No authorized writable pricing fields supplied for service update.");
    }

    return this.request<PricebookService>(
      `/pricebook/v2/tenant/${this.tenant.tenantId}/services/${serviceId}`,
      {
        method: "PATCH",
        body: JSON.stringify(safeUpdates),
      },
      {
        operation: "updateService",
        idempotent: true,
        // The documented answer is the updated service. Only this service showing every price sent confirms it.
        confirm: (answer) => answer?.id === serviceId && sent.every(([field, cents]) => toCents(answer[field]) === cents),
      },
    );
  }

  async updateMaterial(
    materialId: number,
    updates: { price?: number },
  ): Promise<PricebookMaterial> {
    return this.request<PricebookMaterial>(
      `/pricebook/v2/tenant/${this.tenant.tenantId}/materials/${materialId}`,
      {
        method: "PATCH",
        body: JSON.stringify(updates),
      },
      { operation: "updateMaterial", idempotent: true },
    );
  }

  async updateEquipment(
    equipmentId: number,
    updates: { price?: number },
  ): Promise<PricebookEquipment> {
    return this.request<PricebookEquipment>(
      `/pricebook/v2/tenant/${this.tenant.tenantId}/equipment/${equipmentId}`,
      {
        method: "PATCH",
        body: JSON.stringify(updates),
      },
      { operation: "updateEquipment", idempotent: true },
    );
  }

  async getGLAccounts(): Promise<GLAccount[]> {
    const allAccounts: GLAccount[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const url = `/pricebook/v2/tenant/${this.tenant.tenantId}/accounts?pageSize=500&page=${page}`;
      const response = await this.request<{
        data: Array<{
          id: number;
          name: string;
          number: string | null;
          type: string;
          active: boolean;
        }>;
        hasMore: boolean;
      }>(url, {}, { operation: "glAccounts", idempotent: true });

      const pageItems = Array.isArray(response?.data) ? response.data : [];
      const mappedAccounts: GLAccount[] = pageItems.map((acc) => ({
        id: acc.id,
        name: acc.name,
        number: acc.number ?? undefined,
        type: acc.type,
        active: acc.active,
      }));

      allAccounts.push(...mappedAccounts);
      hasMore = Boolean(response.hasMore) && pageItems.length > 0;
      page++;
      if (page > 20) break;
    }

    return allAccounts;
  }

  async createService(serviceData: CreateServiceRequest): Promise<PricebookService> {
    const payload: Record<string, any> = {
      code: serviceData.code,
      displayName: serviceData.displayName,
      active: serviceData.active ?? true,
    };

    if (serviceData.description) payload.description = serviceData.description;
    if (serviceData.warranty && serviceData.warranty.description) {
      payload.warranty = serviceData.warranty;
    }
    if (typeof serviceData.taxable === "boolean") payload.taxable = serviceData.taxable;
    if (typeof serviceData.price === "number" && !isNaN(serviceData.price)) payload.price = serviceData.price;
    if (typeof serviceData.memberPrice === "number" && !isNaN(serviceData.memberPrice)) payload.memberPrice = serviceData.memberPrice;
    if (typeof serviceData.hours === "number" && !isNaN(serviceData.hours)) payload.hours = serviceData.hours;
    if (serviceData.categories && serviceData.categories.length > 0) payload.categories = serviceData.categories;
    if (serviceData.account) payload.account = serviceData.account;
    if (typeof serviceData.allowDiscountCodes === "boolean") payload.allowDiscountCodes = serviceData.allowDiscountCodes;
    if (typeof serviceData.allowMembershipDiscounts === "boolean") payload.allowMembershipDiscounts = serviceData.allowMembershipDiscounts;

    // Non-idempotent POST: never resent after an unanswered or server-error response, and a service found
    // by the same code is not proof that this request created it.
    const created = await this.request<PricebookService>(
      `/pricebook/v2/tenant/${this.tenant.tenantId}/services`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      { operation: "createService", idempotent: false, maxRetries: 0 },
    );
    // A success status proves nothing by itself: the answer has to identify the service.
    const { id, code } = (created && typeof created === "object" && !Array.isArray(created) ? created : {}) as { id?: unknown; code?: unknown };
    const otherCode = code !== undefined && code !== null && code !== ""
      && (typeof code !== "string" || code.trim().toLowerCase() !== serviceData.code.trim().toLowerCase());
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || otherCode) {
      throw new ServiceTitanAmbiguousWriteError("ServiceTitan's answer did not identify the created service.");
    }
    return created;
  }

  /**
   * Fetch the highest hourly pay rate among all active technicians.
   * Names and per-technician compensation are never logged, returned, or persisted.
   */
  async getHighestTechnicianRate(): Promise<{
    rate: number;
  }> {
    const techMap = new Map<number, number | null>();

    const listEndpoints = [
      `/settings/v2/tenant/${this.tenant.tenantId}/technicians`,
      `/hrm/v2/tenant/${this.tenant.tenantId}/technicians`,
      `/dispatch/v2/tenant/${this.tenant.tenantId}/technicians`,
      `/jpm/v2/tenant/${this.tenant.tenantId}/technicians`,
    ];

    for (const source of listEndpoints) {
      if (techMap.size > 0) break;
      try {
        let page = 1;
        let hasMore = true;
        while (hasMore && page <= 20) {
          const resp = await this.request<any>(
            `${source}?pageSize=200&page=${page}`,
            {},
            { operation: "technicians", idempotent: true },
          );
          const items: any[] = Array.isArray(resp)
            ? resp
            : (resp?.data ?? resp?.items ?? resp?.result ?? resp?.technicians ?? resp?.employees ?? []);
          for (const rec of items) {
            const id: number | undefined =
              rec.id ?? rec.technicianId ?? rec.technician?.id ?? rec.employeeId;
            if (rec.active === false || rec.isActive === false) continue;
            const rate: number | null =
              rec.hourlyRate != null ? Number(rec.hourlyRate) : null;
            if (id != null) techMap.set(id, rate !== null && Number.isFinite(rate) && rate >= 0 ? rate : null);
          }
          hasMore = (resp?.hasMore ?? resp?.more ?? false) && items.length > 0;
          page++;
        }
      } catch {
        if (techMap.size > 0) {
          throw new Error("Could not retrieve the complete active technician list. Check the tenant connection.");
        }
      }
    }

    if (techMap.size === 0) {
      throw new Error(
        "Could not retrieve technicians. Enable the Technicians read permission and check the tenant connection.",
      );
    }

    const allHaveRate = Array.from(techMap.values()).every((rate) => rate !== null);
    const rates: number[] = [];

    if (allHaveRate) {
      for (const rate of Array.from(techMap.values())) rates.push(rate!);
    } else {
      const BATCH = 5;
      for (const rate of Array.from(techMap.values())) {
        if (rate !== null) rates.push(rate);
      }
      const techEntries = Array.from(techMap.entries())
        .filter(([, rate]) => rate === null)
        .map(([id]) => id);
      for (let i = 0; i < techEntries.length; i += BATCH) {
        const batch = techEntries.slice(i, i + BATCH);
        const settled = await Promise.allSettled(
          batch.map(async (techId) => {
            const settings = await this.request<any>(
              `/payroll/v2/tenant/${this.tenant.tenantId}/technicians/${techId}/payroll-settings`,
              {},
              { operation: "technicians", idempotent: true },
            );
            if (settings.hourlyRate == null) throw new Error("Hourly rate unavailable");
            const rate = Number(settings.hourlyRate);
            if (!Number.isFinite(rate) || rate < 0) return null;
            return rate;
          }),
        );
        if (settled.some((result) => result.status === "rejected" || result.value === null)) {
          throw new Error("Could not read all active technician pay rates. Check Payroll Settings read access.");
        }
        for (const r of settled) {
          if (r.status === "fulfilled" && r.value !== null) rates.push(r.value);
        }
      }
    }

    if (rates.length === 0) {
      throw new Error(
        "Could not retrieve technician pay rates. Enable the Payroll Settings read permission and confirm pay rates are configured.",
      );
    }

    const highestRate = Math.max(...rates);
    if (highestRate <= 0) {
      throw new Error(
        "ServiceTitan returned no positive technician pay rate. Confirm pay rates are configured for the tenant.",
      );
    }

    return { rate: highestRate };
  }

  /**
   * Structured ServiceTitan technician compensation resolution using the existing supported endpoints:
   * - Active technician listing: /settings/v2/tenant/{tenantId}/technicians (with /hrm/v2, /dispatch/v2, /jpm/v2 fallbacks)
   * - Per-technician payroll settings when list omits hourlyRate: /payroll/v2/tenant/{tenantId}/technicians/{techId}/payroll-settings
   * - Compensation field: hourlyRate
   * Names and per-technician compensation are never logged, returned, or persisted.
   */
  async getTechnicianCompensationStatus(): Promise<{
    status:
      | "servicetitan_valid"
      | "servicetitan_partial"
      | "servicetitan_zero"
      | "servicetitan_missing"
      | "missing_permissions"
      | "auth_failure"
      | "api_error";
    rate: number | null;
    activeTechCount: number;
    positiveRateCount: number;
    zeroRateCount: number;
    missingRateCount: number;
    warningMessage: string | null;
    errorMessage: string | null;
  }> {
    const classifyApiError = (err: unknown): "auth_failure" | "missing_permissions" | "api_error" => {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (/\b401\b|unauthorized|invalid_client|oauth|token/i.test(msg)) return "auth_failure";
      if (/\b403\b|forbidden|permission|scope/i.test(msg)) return "missing_permissions";
      return "api_error";
    };

    const techMap = new Map<number, number | null>();
    const listEndpoints = [
      `/settings/v2/tenant/${this.tenant.tenantId}/technicians`,
      `/hrm/v2/tenant/${this.tenant.tenantId}/technicians`,
      `/dispatch/v2/tenant/${this.tenant.tenantId}/technicians`,
      `/jpm/v2/tenant/${this.tenant.tenantId}/technicians`,
    ];

    let listSucceeded = false;
    let lastListError: unknown = null;

    for (const source of listEndpoints) {
      if (listSucceeded) break;
      try {
        let page = 1;
        let hasMore = true;
        while (hasMore && page <= 20) {
          const resp = await this.request<any>(
            `${source}?pageSize=200&page=${page}`,
            {},
            { operation: "technicians", idempotent: true },
          );
          const items: any[] = Array.isArray(resp)
            ? resp
            : (resp?.data ?? resp?.items ?? resp?.result ?? resp?.technicians ?? resp?.employees ?? []);
          for (const rec of items) {
            const id: number | undefined =
              rec.id ?? rec.technicianId ?? rec.technician?.id ?? rec.employeeId;
            if (rec.active === false || rec.isActive === false) continue;
            const rate: number | null =
              rec.hourlyRate != null ? Number(rec.hourlyRate) : null;
            if (id != null) techMap.set(id, rate !== null && Number.isFinite(rate) && rate >= 0 ? rate : null);
          }
          listSucceeded = true;
          hasMore = (resp?.hasMore ?? resp?.more ?? false) && items.length > 0;
          page++;
        }
      } catch (err) {
        lastListError = err;
        if (techMap.size > 0) {
          const errKind = classifyApiError(err);
          return {
            status: errKind,
            rate: null,
            activeTechCount: techMap.size,
            positiveRateCount: 0,
            zeroRateCount: 0,
            missingRateCount: techMap.size,
            warningMessage: null,
            errorMessage: "Could not retrieve the complete active technician list from ServiceTitan. Check the tenant connection and try again.",
          };
        }
      }
    }

    if (!listSucceeded) {
      const errKind = classifyApiError(lastListError);
      const errorMessage =
        errKind === "auth_failure"
          ? "ServiceTitan authentication failed for this tenant. Verify Client ID, Client Secret, and App Key."
          : errKind === "missing_permissions"
            ? "ServiceTitan denied access to technician records (HTTP 403). Enable Technicians and Payroll Settings read permissions in ServiceTitan."
            : "Temporary ServiceTitan API error while retrieving technician compensation. Please retry shortly.";
      return {
        status: errKind,
        rate: null,
        activeTechCount: 0,
        positiveRateCount: 0,
        zeroRateCount: 0,
        missingRateCount: 0,
        warningMessage: null,
        errorMessage,
      };
    }

    if (techMap.size === 0) {
      return {
        status: "servicetitan_missing",
        rate: null,
        activeTechCount: 0,
        positiveRateCount: 0,
        zeroRateCount: 0,
        missingRateCount: 0,
        warningMessage: "ServiceTitan returned no active technician records for this tenant. Update technician records in ServiceTitan or enter a manual compensation rate to continue.",
        errorMessage: null,
      };
    }

    const positiveRates: number[] = [];
    let zeroRateCount = 0;
    let missingRateCount = 0;
    const missingIds: number[] = [];

    for (const [id, rate] of Array.from(techMap.entries())) {
      if (rate === null) {
        missingIds.push(id);
      } else if (rate > 0) {
        positiveRates.push(rate);
      } else {
        zeroRateCount++;
      }
    }

    if (missingIds.length > 0) {
      const BATCH = 5;
      for (let i = 0; i < missingIds.length; i += BATCH) {
        const batch = missingIds.slice(i, i + BATCH);
        const settled = await Promise.allSettled(
          batch.map(async (techId) => {
            const settings = await this.request<any>(
              `/payroll/v2/tenant/${this.tenant.tenantId}/technicians/${techId}/payroll-settings`,
              {},
              { operation: "technicians", idempotent: true },
            );
            if (settings?.hourlyRate == null) return null;
            const rate = Number(settings.hourlyRate);
            return Number.isFinite(rate) && rate >= 0 ? rate : null;
          }),
        );
        for (const r of settled) {
          if (r.status === "rejected") {
            const errKind = classifyApiError(r.reason);
            const errorMessage =
              errKind === "auth_failure"
                ? "ServiceTitan authentication failed while reading technician payroll settings."
                : errKind === "missing_permissions"
                  ? "ServiceTitan denied access to technician payroll settings (HTTP 403). Enable Payroll Settings read access in ServiceTitan."
                  : "Temporary ServiceTitan API error while reading technician payroll settings. Please retry shortly.";
            return {
              status: errKind,
              rate: null,
              activeTechCount: techMap.size,
              positiveRateCount: positiveRates.length,
              zeroRateCount,
              missingRateCount: missingIds.length,
              warningMessage: null,
              errorMessage,
            };
          }
          if (r.value === null) {
            missingRateCount++;
          } else if (r.value > 0) {
            positiveRates.push(r.value);
          } else {
            zeroRateCount++;
          }
        }
      }
    }

    const activeTechCount = techMap.size;
    if (positiveRates.length === 0) {
      const isZero = zeroRateCount > 0;
      return {
        status: isZero ? "servicetitan_zero" : "servicetitan_missing",
        rate: null,
        activeTechCount,
        positiveRateCount: 0,
        zeroRateCount,
        missingRateCount,
        warningMessage: isZero
          ? "ServiceTitan does not contain a valid positive hourly technician pay rate for this tenant (all active technicians have $0.00). Update the technician compensation records in ServiceTitan or enter a manual compensation rate to continue."
          : "ServiceTitan does not contain technician hourly compensation records for this tenant. Update technician compensation records in ServiceTitan or enter a manual compensation rate to continue.",
        errorMessage: null,
      };
    }

    const highestRate = Math.max(...positiveRates);
    const incompleteCount = zeroRateCount + missingRateCount;
    if (incompleteCount > 0) {
      return {
        status: "servicetitan_partial",
        rate: highestRate,
        activeTechCount,
        positiveRateCount: positiveRates.length,
        zeroRateCount,
        missingRateCount,
        warningMessage: `Using highest valid ServiceTitan rate ($${highestRate.toFixed(2)}/hr), but ${incompleteCount} of ${activeTechCount} active technician(s) have zero or missing pay rates. Missing technician compensation records could affect the accuracy of the highest-rate calculation.`,
        errorMessage: null,
      };
    }

    return {
      status: "servicetitan_valid",
      rate: highestRate,
      activeTechCount,
      positiveRateCount: positiveRates.length,
      zeroRateCount: 0,
      missingRateCount: 0,
      warningMessage: null,
      errorMessage: null,
    };
  }

  /** An error carries `notApplied` when the image is certainly not attached to the service. */
  async uploadServiceImage(serviceId: number, imageBuffer: Buffer, filename: string, mimeType: string): Promise<any> {
    // Storing the file attaches nothing, so any failure up to the update leaves the service unchanged.
    const uploaded = await this.storeImage(imageBuffer, filename, mimeType).catch((error: any) => {
      throw Object.assign(error, { notApplied: true, writeOutcome: "not_dispatched" });
    });
    // The documented answer is the updated service with its assets. Only that service listing the stored file
    // confirms the attachment; anything else may or may not have applied.
    return this.request<any>(
      `/pricebook/v2/tenant/${this.tenant.tenantId}/services/${serviceId}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          assets: [{ type: "Image", url: uploaded }],
        }),
      },
      {
        operation: "uploadImage",
        idempotent: true,
        confirm: (answer) => answer?.id === serviceId && Array.isArray(answer.assets)
          && answer.assets.some((asset: any) => asset?.type === "Image" && asset.url === uploaded),
      },
    );
  }

  private async storeImage(imageBuffer: Buffer, filename: string, mimeType: string): Promise<string> {
    const token = await this.getAccessToken();

    const formData = new FormData();
    const blob = new Blob([imageBuffer], { type: mimeType });
    formData.append("file", blob, filename);

    const stop = await this.beforeWrite?.(false);
    if (stop) throw new Error(`Not sent. ${stop.message}`);

    this.metrics?.recordRequest("uploadImage");
    const url = `${this.baseUrl}/pricebook/v2/tenant/${this.tenant.tenantId}/images`;
    const uploadResponse = await this.resolveTransportFetch(url)(url, {
      method: "POST",
      signal: AbortSignal.timeout(this.requestTimeoutMs),
      headers: {
        Authorization: `Bearer ${token}`,
        "ST-App-Key": this.tenant.appKey,
      },
      body: formData,
    });

    if (!uploadResponse.ok) {
      throw new Error(`Failed to upload image: ${uploadResponse.status}`);
    }

    const uploadResult: any = await uploadResponse.json();
    if (typeof uploadResult?.path !== "string" || !uploadResult.path.trim()) {
      throw new Error("ServiceTitan did not return a stored image.");
    }
    return uploadResult.path;
  }
}

interface GLAccount {
  id: number;
  name: string;
  number?: string;
  type?: string;
  detailType?: string;
  active: boolean;
}

interface CreateServiceRequest {
  code: string;
  displayName: string;
  description?: string;
  warranty?: { duration: number; description: string };
  taxable?: boolean;
  active?: boolean;
  price?: number;
  memberPrice?: number;
  hours?: number;
  categories?: number[];
  account?: string;
  allowDiscountCodes?: boolean;
  allowMembershipDiscounts?: boolean;
}

export type { PricebookCategory, PricebookService, PricebookMaterial, PricebookEquipment, GLAccount, CreateServiceRequest };
