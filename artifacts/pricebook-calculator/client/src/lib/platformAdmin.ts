const PREFIX = "/api/platform-admin";

export class PlatformApiError extends Error {
  code?: string;
  status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ListEnvelope<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

let csrfToken: string | null = null;

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new PlatformApiError(body?.message || `Request failed (${res.status})`, res.status, body?.code);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

async function fetchCsrf(): Promise<string> {
  const res = await fetch(`${PREFIX}/csrf`, { credentials: "include" });
  const body = await parse<{ token: string }>(res);
  csrfToken = body.token;
  return body.token;
}

export async function paGet<T>(path: string): Promise<T> {
  const res = await fetch(`${PREFIX}${path}`, { credentials: "include" });
  return parse<T>(res);
}

export async function paSend<T>(
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
  options?: { retryOnCsrf?: boolean },
): Promise<T> {
  const retryOnCsrf = options?.retryOnCsrf ?? true;
  const send = async (token: string) =>
    fetch(`${PREFIX}${path}`, {
      method,
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-Platform-CSRF": token },
      body: JSON.stringify(body ?? {}),
    });
  let res = await send(csrfToken ?? (await fetchCsrf()));
  if (retryOnCsrf && res.status === 403) {
    const peek = await res.clone().json().catch(() => null);
    if (typeof peek?.code === "string" && peek.code.toLowerCase().includes("csrf")) {
      res = await send(await fetchCsrf());
    }
  }
  return parse<T>(res);
}

export async function paDownloadCsv(path: string, body: unknown): Promise<{ blob: Blob; filename: string }> {
  const send = async (token: string) =>
    fetch(`${PREFIX}${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-Platform-CSRF": token },
      body: JSON.stringify(body ?? {}),
    });
  let res = await send(csrfToken ?? (await fetchCsrf()));
  if (res.status === 403) {
    const peek = await res.clone().json().catch(() => null);
    if (typeof peek?.code === "string" && peek.code.toLowerCase().includes("csrf")) {
      res = await send(await fetchCsrf());
    }
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new PlatformApiError(errBody?.message || `Export failed (${res.status})`, res.status, errBody?.code);
  }
  const cd = res.headers.get("content-disposition") ?? "";
  const match = cd.match(/filename="([^"]+)"/i);
  const filename = match?.[1] ?? "inquiries-export.csv";
  const blob = await res.blob();
  return { blob, filename };
}

export function qs(params: Record<string, string | number | undefined | null>) {
  const u = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  });
  const s = u.toString();
  return s ? `?${s}` : "";
}

export function errorText(err: unknown): string {
  if (err instanceof PlatformApiError && err.code === "reauthentication_required") {
    return "This action requires a recent sign-in. Sign out, sign back in, then retry.";
  }
  return err instanceof Error ? err.message : "Something went wrong.";
}

export function fmtDate(v: string | null | undefined) {
  if (!v) return "—";
  const d = new Date(v);
  return isNaN(d.getTime()) ? v : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
