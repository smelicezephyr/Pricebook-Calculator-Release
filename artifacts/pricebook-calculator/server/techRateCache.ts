import { createHash } from "node:crypto";

export interface TechRateCacheScope {
  workspaceId?: number | null;
  tenantId?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  appKey?: string | null;
}

interface RateEntry {
  rate: number;
  cachedAt: number;
  scopeFingerprint: string | null;
}

export const TECH_RATE_CACHE_TTL_MS = 60 * 60 * 1000;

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
  if (Date.now() - entry.cachedAt > TECH_RATE_CACHE_TTL_MS) {
    cache.delete(tenantDbId);
    return null;
  }
  const requestedFingerprint = computeTechRateScopeFingerprint(scope);
  if (requestedFingerprint && entry.scopeFingerprint && entry.scopeFingerprint !== requestedFingerprint) {
    // Credential rotation or workspace/tenant change — invalidate stale cached pay rate immediately
    cache.delete(tenantDbId);
    return null;
  }
  return entry;
}

export function setCachedTechRate(tenantDbId: number, rate: number, scope?: TechRateCacheScope): void {
  cache.set(tenantDbId, {
    rate,
    cachedAt: Date.now(),
    scopeFingerprint: computeTechRateScopeFingerprint(scope),
  });
}

export function clearCachedTechRate(tenantDbId: number): void {
  cache.delete(tenantDbId);
}
