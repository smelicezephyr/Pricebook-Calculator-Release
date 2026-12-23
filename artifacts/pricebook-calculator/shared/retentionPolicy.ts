/**
 * Provisional Data Retention Policy Configuration (Phase 6G.12F.5 — Part B.5)
 *
 * IMPORTANT GOVERNANCE CONSTRAINTS:
 * - All retention periods below are PROVISIONAL business recommendations pending explicit owner approval.
 * - Automated deletion, scheduled purges, retention enforcement, and background cleanup jobs
 *   are STRICTLY DISABLED (enforcementEnabled: false).
 * - These periods DO NOT apply to ServiceTitan-derived data (governed separately by Gate B
 *   ServiceTitan Tenant Lifecycle ADR and contractual review).
 */

export type RetentionUnit = "days" | "months";

export interface ProvisionalRetentionRule {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  readonly unit: RetentionUnit;
  readonly triggerEvent: string;
  readonly appliesToServiceTitanDerivedData: false;
  readonly enforcementEnabled: false;
  readonly approvalStatus: "provisional_pending_owner_approval";
}

export interface ProvisionalRetentionPolicyConfig {
  readonly version: string;
  readonly enforcementEnabled: false;
  readonly approvalStatus: "provisional_pending_owner_approval";
  readonly appliesToServiceTitanDerivedData: false;
  readonly rules: {
    readonly activeProspects: ProvisionalRetentionRule;
    readonly declinedProspects: ProvisionalRetentionRule;
    readonly withdrawnProspects: ProvisionalRetentionRule;
    readonly abandonedOnboardingDrafts: ProvisionalRetentionRule;
    readonly expiredInvitations: ProvisionalRetentionRule;
    readonly notificationHistory: ProvisionalRetentionRule;
    readonly loginHistory: ProvisionalRetentionRule;
  };
}

export const PROVISIONAL_RETENTION_POLICY: ProvisionalRetentionPolicyConfig = {
  version: "2026-04-provisional-v1",
  enforcementEnabled: false,
  approvalStatus: "provisional_pending_owner_approval",
  appliesToServiceTitanDerivedData: false,
  rules: {
    activeProspects: {
      key: "active_prospects",
      label: "Active prospects",
      value: 24,
      unit: "months",
      triggerEvent: "last_interaction",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
    declinedProspects: {
      key: "declined_prospects",
      label: "Declined prospects",
      value: 180,
      unit: "days",
      triggerEvent: "marked_declined",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
    withdrawnProspects: {
      key: "withdrawn_prospects",
      label: "Withdrawn prospects",
      value: 90,
      unit: "days",
      triggerEvent: "marked_withdrawn",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
    abandonedOnboardingDrafts: {
      key: "abandoned_onboarding_drafts",
      label: "Abandoned onboarding drafts",
      value: 30,
      unit: "days",
      triggerEvent: "last_updated",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
    expiredInvitations: {
      key: "expired_invitations",
      label: "Expired invitations",
      value: 30,
      unit: "days",
      triggerEvent: "expired_at",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
    notificationHistory: {
      key: "notification_history",
      label: "Notification history",
      value: 12,
      unit: "months",
      triggerEvent: "created_at",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
    loginHistory: {
      key: "login_history",
      label: "Login history",
      value: 12,
      unit: "months",
      triggerEvent: "created_at",
      appliesToServiceTitanDerivedData: false,
      enforcementEnabled: false,
      approvalStatus: "provisional_pending_owner_approval",
    },
  },
} as const;
