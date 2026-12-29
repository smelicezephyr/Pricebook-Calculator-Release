export type FoundingStage =
  | "seat_requested"
  | "under_review"
  | "qualified"
  | "approved"
  | "invited"
  | "enrollment_started"
  | "subscription_activated"
  | "active_customer"
  | "declined"
  | "withdrawn";

export interface SalesInquiryRow {
  id: number;
  environment?: "development" | "production";
  inquiry_type: "enterprise" | "consultant_partner" | "founding_customer";
  status: "new" | "contacted" | "qualified" | "proposal_sent" | "won" | "lost";
  acquisition_stage?: FoundingStage | null;
  acquisition_stage_label?: string | null;
  allowed_next_stages?: FoundingStage[];
  is_test_record?: boolean;
  test_classified_at?: string | null;
  test_classified_by_name?: string | null;
  test_classification_reason?: string | null;
  first_name: string;
  last_name: string;
  business_email: string;
  company_name: string;
  job_title: string | null;
  company_website: string | null;
  tenant_count_label: string | null;
  current_client_tenants: number | null;
  anticipated_client_tenants: number | null;
  estimated_monthly_cents: number | null;
  annual_revenue_range: string | null;
  requirements: string;
  internal_notes: string | null;
  interested_plan_id: string | null;
  preferred_interval: string | null;
  additional_pro_tenants: number | null;
  contact_consent?: boolean;
  marketing_consent?: boolean;
  original_marketing_consent?: boolean | null;
  marketing_consent_withdrawn_at?: string | null;
  marketing_consent_withdrawn_by_name?: string | null;
  marketing_consent_withdrawal_reason?: string | null;
  inquiry_withdrawn_at?: string | null;
  inquiry_reopened_at?: string | null;
  inquiry_is_withdrawn?: boolean;
  marketing_reconsented_at?: string | null;
  marketing_suppressed?: boolean;
  marketing_consent_required?: boolean;
  inquiry_withdrawal_effective_at?: string | null;
  inquiry_withdrawn_by_name?: string | null;
  inquiry_withdrawal_reason?: string | null;
  consent_recorded_at?: string | null;
  disclosure_version?: string | null;
  duplicate_submission_count?: number;
  last_duplicate_at?: string | null;
  qualification_status: string | null;
  created_at: string;
  updated_at: string;
}

export type PrivacyRequestType =
  | "access"
  | "correction"
  | "marketing_withdrawal"
  | "inquiry_withdrawal"
  | "personal_data_deletion";

export type PrivacyRequestStatus =
  | "received"
  | "verification_pending"
  | "verified"
  | "in_progress"
  | "completed"
  | "declined";

export interface PrivacyRequestRow {
  id: number;
  inquiry_id: number;
  environment: "development" | "production";
  request_type: PrivacyRequestType;
  status: PrivacyRequestStatus;
  requested_at: string;
  completed_at: string | null;
  actor_user_id: number | null;
  actor_name: string | null;
  reason: string;
  created_at: string;
  updated_at: string;
  /** Set on reviews of an earlier email address; they are resolved through their own action. */
  previous_address_review?: "open" | "resolved" | null;
}

export interface SalesInquiryAuditRow {
  id: number;
  inquiry_id: number;
  environment?: string;
  actor_name: string | null;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
}

export const PRIVACY_REQUEST_TYPE_LABELS: Record<PrivacyRequestType, string> = {
  access: "Access Request",
  correction: "Correction Request",
  marketing_withdrawal: "Marketing Withdrawal",
  inquiry_withdrawal: "Inquiry Withdrawal",
  personal_data_deletion: "Personal Data Deletion",
};

export const PRIVACY_REQUEST_STATUS_LABELS: Record<PrivacyRequestStatus, string> = {
  received: "Received",
  verification_pending: "Verification Pending",
  verified: "Verified",
  in_progress: "In Progress",
  completed: "Completed",
  declined: "Declined",
};

export const LEGACY_STATUS_LABELS: Record<SalesInquiryRow["status"], string> = {
  new: "New",
  contacted: "Contacted",
  qualified: "Qualified",
  proposal_sent: "Proposal Sent",
  won: "Won",
  lost: "Lost",
};

export const FOUNDING_STAGE_LABELS: Record<FoundingStage, string> = {
  seat_requested: "Seat Requested",
  under_review: "Under Review",
  qualified: "Qualified",
  approved: "Approved",
  invited: "Invited",
  enrollment_started: "Enrollment Started",
  subscription_activated: "Subscription Activated",
  active_customer: "Active Customer",
  declined: "Declined",
  withdrawn: "Withdrawn",
};

export const LOCKED_COMMERCIAL_STAGES: readonly { stage: FoundingStage; reason: string }[] = [
  { stage: "invited", reason: "Locked while public registration and customer checkout remain disabled." },
  { stage: "enrollment_started", reason: "Locked while commercial enrollment remains disabled." },
  { stage: "subscription_activated", reason: "Derived strictly from verified Stripe billing activation (never manual)." },
  { stage: "active_customer", reason: "Derived strictly from verified active workspace & billing state (never manual)." },
];

export function displayPlanName(planId: string | null | undefined): string {
  if (planId === "starter") return "Starter";
  if (planId === "growth") return "Growth";
  if (planId === "pro") return "Multi-Location / Pro";
  return "Not Provided";
}

export function displayInterval(interval: string | null | undefined): string {
  if (interval === "annual") return "Annual";
  if (interval === "monthly") return "Monthly";
  return "Not Provided";
}

export function displayStageOrStatus(raw: string | null | undefined): string {
  if (!raw) return "—";
  if (raw === "note_added") return "Internal Note";
  if (raw === "pending_review") return "Seat Requested";
  if (raw in FOUNDING_STAGE_LABELS) return FOUNDING_STAGE_LABELS[raw as FoundingStage];
  if (raw in LEGACY_STATUS_LABELS) return LEGACY_STATUS_LABELS[raw as SalesInquiryRow["status"]];
  return raw.replace(/_/g, " ");
}

export function requiresReason(fromStage: FoundingStage, toStage: FoundingStage): boolean {
  if (toStage === "approved" || toStage === "declined" || toStage === "withdrawn") return true;
  if (fromStage === "approved") return true;
  if ((fromStage === "declined" || fromStage === "withdrawn") && toStage === "under_review") return true;
  return false;
}
