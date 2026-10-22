interface RateEntry {
  rate: number;
  cachedAt: number;
}

export const TECH_RATE_CACHE_TTL_MS = 60 * 60 * 1000;

const cache = new Map<number, RateEntry>();

export function getCachedTechRate(tenantDbId: number): RateEntry | null {
  const entry = cache.get(tenantDbId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > TECH_RATE_CACHE_TTL_MS) {
    cache.delete(tenantDbId);
    return null;
  }
  return entry;
}

export function setCachedTechRate(tenantDbId: number, rate: number): void {
  cache.set(tenantDbId, { rate, cachedAt: Date.now() });
}

export function clearCachedTechRate(tenantDbId: number): void {
  cache.delete(tenantDbId);
}
