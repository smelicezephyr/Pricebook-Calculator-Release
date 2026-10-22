const zipCache = new Map<string, { exists: boolean; expiresAt: number }>();

/** Geography validation only; this service never supplies a tax rate. */
export async function verifyUsZip(zipCode: string): Promise<"valid" | "invalid" | "unavailable"> {
  const zip = zipCode.slice(0, 5);
  if (!/^\d{5}$/.test(zip)) return "invalid";
  const cached = zipCache.get(zip);
  if (cached && cached.expiresAt > Date.now()) return cached.exists ? "valid" : "invalid";
  try {
    const response = await fetch(`https://api.zippopotam.us/us/${zip}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 404 && !response.ok) return "unavailable";
    const exists = response.ok;
    if (zipCache.size >= 1000) zipCache.clear();
    zipCache.set(zip, { exists, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
    return exists ? "valid" : "invalid";
  } catch {
    return "unavailable";
  }
}
