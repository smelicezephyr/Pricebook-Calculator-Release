/**
 * Proof that this server confirmed a creation, for attaching the new task's image. Signed, not stored: the
 * browser carries it but can't change it. It names who created what, where, and lapses quickly.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ApprovedTarget } from "./pushAuthorization";

const LIFETIME_MS = 10 * 60_000;

export type CreationGrant = ApprovedTarget & { serviceId: number; expiresAt: number };

function sign(payload: string): Buffer | null {
  const secret = process.env.SESSION_SECRET?.trim();
  if (!secret) return null;
  const key = createHmac("sha256", secret).update("pricebook:creation-grant:v1").digest();
  return createHmac("sha256", key).update(payload).digest();
}

/** Null if it can't be signed; image upload is then unavailable. */
export function issueCreationGrant(target: ApprovedTarget, serviceId: number): string | null {
  const payload = Buffer.from(JSON.stringify({ ...target, serviceId, expiresAt: Date.now() + LIFETIME_MS })).toString("base64url");
  const mac = sign(payload);
  return mac && `${payload}.${mac.toString("base64url")}`;
}

export function readCreationGrant(token: unknown): CreationGrant | null {
  if (typeof token !== "string") return null;
  const [payload, mac, extra] = token.split(".");
  if (!payload || !mac || extra !== undefined) return null;
  const expected = sign(payload);
  const given = Buffer.from(mac, "base64url");
  if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const grant = JSON.parse(Buffer.from(payload, "base64url").toString()) as CreationGrant;
  return grant.expiresAt > Date.now() ? grant : null;
}
