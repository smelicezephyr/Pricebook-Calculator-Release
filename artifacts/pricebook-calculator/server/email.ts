/**
 * Application email that is not part of the public inquiry flow. Everything here goes through the governed
 * notification service (suppression, delivery modes, allowlist, send budget, idempotency and outbox audit).
 * Nothing in this file talks to a mail provider.
 */
import { pool } from "./db";
import { sanitizeTrustedActionUrl, type NotificationType } from "./emailTemplates";
import { resolveEmailConfig, scheduleNotification } from "./notificationService";
import { preferenceEnabledSql } from "./notificationPreferences";

/** "sent" means the provider accepted the message. Anything else must not be presented as sent. */
export type EmailDeliveryStatus = "sent" | "suppressed" | "unconfirmed" | "failed";

async function deliverGoverned(params: {
  businessEventKey: string;
  notificationType: NotificationType;
  recipientEmail: string;
  templateData: Record<string, unknown>;
  correlationId: string;
}): Promise<EmailDeliveryStatus> {
  if (!resolveEmailConfig().isDevelopmentEnv) return "suppressed";
  try {
    const result = await scheduleNotification(params);
    // Mock mode records "accepted" without contacting anyone.
    if (result.deliveryMode !== "test_allowlist" || result.state === "suppressed") return "suppressed";
    if (result.state === "accepted" || result.state === "delivered") return "sent";
    if (["reserved", "sending", "reconciliation_required"].includes(result.state)) return "unconfirmed";
    return "failed";
  } catch {
    // The error is not logged: database and provider errors can quote addresses or message contents.
    console.warn(`[Email] ${params.notificationType} could not be scheduled`);
    return "failed";
  }
}

/**
 * The invitation link is passed to the template only. The outbox stores a masked and hashed address and an
 * event key built from the invitation id and expiry, never the token, link or message.
 */
export async function sendWorkspaceInvitationEmail(invitation: {
  id: number;
  email: string;
  workspaceName: string;
  expiresAt: Date | string;
  acceptUrl: string;
}): Promise<EmailDeliveryStatus> {
  if (!resolveEmailConfig().isDevelopmentEnv) return "suppressed";
  // Never send an invitation whose link the template would have to drop.
  if (!sanitizeTrustedActionUrl(invitation.acceptUrl)) return "failed";
  return deliverGoverned({
    businessEventKey: `workspace_invitation:${invitation.id}:${new Date(invitation.expiresAt).toISOString()}`,
    notificationType: "workspace_invitation",
    recipientEmail: invitation.email,
    templateData: { workspaceName: invitation.workspaceName, actionUrl: invitation.acceptUrl },
    correlationId: `invitation:${invitation.id}`,
  });
}

export interface PushSummary {
  tenantName: string;
  pushedByName: string;
  status: string;
  processedCount: number;
  updatedCount: number;
  skippedCount: number;
  errorCount: number;
}

/**
 * Who may be told about a push, read at the moment of dispatch: the active workspace's owner and
 * administrators (the same rule that grants the admin role and every tenant of that workspace), who are active
 * and have turned the category on for this workspace (see notificationPreferences). Platform role, the legacy
 * global user role and the old account-wide email switch are not used.
 */
export async function resolvePushRecipients(params: {
  workspaceId: number;
  tenantId: number;
  category: "bulk_repricing_completed" | "bulk_repricing_failed";
  userId?: number;
}): Promise<Array<{ id: number; email: string }>> {
  const { rows } = await pool.query(
    `SELECT u.id, u.email
       FROM workspaces w
       JOIN tenants t ON t.workspace_id = w.id AND t.id = $2
       JOIN users u ON u.app_status = 'active'
       LEFT JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = u.id
      WHERE w.id = $1 AND w.status = 'active'
        AND (w.owner_user_id = u.id OR m.role IN ('owner', 'admin') OR m.app_role = 'admin')
        AND ($4::int IS NULL OR u.id = $4)
        AND ${preferenceEnabledSql("u.id", "w.id", "$3")}
      ORDER BY u.id`,
    [params.workspaceId, params.tenantId, params.category, params.userId ?? null],
  );
  return rows;
}

const pushCategory = (errorCount: number) => (errorCount > 0 ? "bulk_repricing_failed" : "bulk_repricing_completed");

/**
 * Re-establishes, from stored records only, that a delayed push notice may still go to this address. The event
 * key names the push and the user; everything else is read now. Returns the current summary, or null to refuse.
 */
export async function authorizePushRetry(businessEventKey: string, recipientEmail: string): Promise<PushSummary | null> {
  const key = /^push_completed:([1-9]\d{0,8}):([1-9]\d{0,8})$/.exec(businessEventKey);
  if (!key) return null;
  const { rows: [push] } = await pool.query(
    `SELECT h.workspace_id, h.tenant_id, h.status, h.processed_count, h.updated_count, h.skipped_count, h.error_count,
            h.pushed_by_name, t.name AS tenant_name
       FROM push_history h JOIN tenants t ON t.id = h.tenant_id AND t.workspace_id = h.workspace_id
      WHERE h.id = $1 AND h.status IN ('completed', 'cancelled')`,
    [Number(key[1])],
  );
  if (!push) return null;
  const [recipient] = await resolvePushRecipients({
    workspaceId: push.workspace_id,
    tenantId: push.tenant_id,
    category: pushCategory(push.error_count ?? 0),
    userId: Number(key[2]),
  });
  if (!recipient || recipient.email.trim().toLowerCase() !== recipientEmail) return null;
  return {
    tenantName: push.tenant_name,
    pushedByName: push.pushed_by_name ?? "Unknown",
    status: push.status,
    processedCount: push.processed_count ?? 0,
    updatedCount: push.updated_count ?? 0,
    skippedCount: push.skipped_count ?? 0,
    errorCount: push.error_count ?? 0,
  };
}

/** One message per push and recipient, however often the worker repeats the job. */
export async function sendPushCompleteNotification(push: {
  historyId: number;
  workspaceId: number | null;
  tenantId: number;
  summary: PushSummary;
}): Promise<EmailDeliveryStatus[]> {
  if (!resolveEmailConfig().isDevelopmentEnv || push.workspaceId === null) return [];
  const scope = {
    workspaceId: push.workspaceId,
    tenantId: push.tenantId,
    category: pushCategory(push.summary.errorCount),
  } as const;
  const statuses: EmailDeliveryStatus[] = [];
  for (const candidate of await resolvePushRecipients(scope)) {
    // Checked again immediately before each send: access can change while earlier messages are being sent.
    const [recipient] = await resolvePushRecipients({ ...scope, userId: candidate.id });
    if (!recipient) continue;
    statuses.push(await deliverGoverned({
      businessEventKey: `push_completed:${push.historyId}:${recipient.id}`,
      notificationType: "push_completed",
      recipientEmail: recipient.email,
      templateData: { ...push.summary },
      correlationId: `push:${push.historyId}`,
    }));
  }
  return statuses;
}
