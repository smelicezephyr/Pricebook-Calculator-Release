import { createHash } from "node:crypto";

export interface TechRateCacheScope {
  workspaceId?: number | null;
  tenantId?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  appKey?: string | null;
}

export interface RateEntry {
  rate: number;
  cachedAt: number;
  scopeFingerprint: string | null;
  activeTechCount?: number | null;
  positiveRateCount?: number | null;
  zeroRateCount?: number | null;
  missingRateCount?: number | null;
  warningMessage?: string | null;
}

export const TECH_RATE_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour fresh cache
// Phase 5 Compensation Data Integrity: bounded maximum stale-cache age (24 hours default).
// Stale compensation data older than this cap is never served; owner confirmation is required before commercial activation.
export const MAX_STALE_TECH_RATE_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours max stale age

const cache = new Map<number, RateEntry>();

export function computeTechRateScopeFingerprint(scope?: TechRateCacheScope): string | null {
  if (!scope) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        scope.workspaceId ?? null,
        scope.tenantId ?? null,
        scope.clientId ?? null,
        scope.clientSecret ?? null,
        scope.appKey ?? null,
      ]),
    )
    .digest("hex");
}

export function getCachedTechRate(tenantDbId: number, scope?: TechRateCacheScope): RateEntry | null {
  const entry = cache.get(tenantDbId);
  if (!entry) return null;
  const requestedFingerprint = computeTechRateScopeFingerprint(scope);
  if (requestedFingerprint && entry.scopeFingerprint && entry.scopeFingerprint !== requestedFingerprint) {
    // Credential rotation or workspace/tenant change — invalidate stale cached pay rate immediately
    cache.delete(tenantDbId);
    return null;
  }
  if (Date.now() - entry.cachedAt > TECH_RATE_CACHE_TTL_MS) {
    return null;
  }
  return entry;
}

export function getStaleCachedTechRate(
  tenantDbId: number,
  scope?: TechRateCacheScope,
  maxStaleAgeMs: number = MAX_STALE_TECH_RATE_AGE_MS,
): (RateEntry & { ageMs: number }) | null {
  const entry = cache.get(tenantDbId);
  if (!entry) return null;
  const requestedFingerprint = computeTechRateScopeFingerprint(scope);
  if (requestedFingerprint && entry.scopeFingerprint && entry.scopeFingerprint !== requestedFingerprint) {
    cache.delete(tenantDbId);
    return null;
  }
  const ageMs = Date.now() - entry.cachedAt;
  if (ageMs <= TECH_RATE_CACHE_TTL_MS) return null;
  if (ageMs > maxStaleAgeMs) {
    cache.delete(tenantDbId);
    return null;
  }
  return { ...entry, ageMs };
}

export function setCachedTechRate(
  tenantDbId: number,
  rate: number,
  scope?: TechRateCacheScope,
  meta?: {
    cachedAt?: number;
    activeTechCount?: number | null;
    positiveRateCount?: number | null;
    zeroRateCount?: number | null;
    missingRateCount?: number | null;
    warningMessage?: string | null;
  },
): void {
  cache.set(tenantDbId, {
    rate,
    cachedAt: meta?.cachedAt ?? Date.now(),
    scopeFingerprint: computeTechRateScopeFingerprint(scope),
    activeTechCount: meta?.activeTechCount ?? null,
    positiveRateCount: meta?.positiveRateCount ?? null,
    zeroRateCount: meta?.zeroRateCount ?? null,
    missingRateCount: meta?.missingRateCount ?? null,
    warningMessage: meta?.warningMessage ?? null,
  });
}

export function clearCachedTechRate(tenantDbId: number): void {
  cache.delete(tenantDbId);
}
