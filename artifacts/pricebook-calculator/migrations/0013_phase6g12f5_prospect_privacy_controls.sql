-- Phase 6G.12F.5 — Gate A Prospect Privacy Controls (Marketing Consent Withdrawal & Privacy Request Tracking)
-- Forward-only, strictly additive, idempotent migration.
-- Preserves all existing inquiry rows, original consent timestamps, and disclosure versions untouched.
-- Never fabricates historical consent timestamps.
-- Does not modify permanent audit tables or migration 0012 immutability triggers.

-- 1. Marketing consent withdrawal tracking columns on sales_inquiries
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS original_marketing_consent boolean;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS marketing_consent_withdrawn_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS marketing_consent_withdrawn_by_user_id integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS marketing_consent_withdrawn_by_name text;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS marketing_consent_withdrawal_reason text;

-- 2. Environment-scoped prospect privacy request tracking table
CREATE TABLE IF NOT EXISTS prospect_privacy_requests (
  id serial PRIMARY KEY,
  inquiry_id integer NOT NULL REFERENCES sales_inquiries(id) ON DELETE CASCADE,
  environment text NOT NULL,
  request_type text NOT NULL,
  status text NOT NULL DEFAULT 'received',
  requested_at timestamp with time zone NOT NULL DEFAULT now(),
  completed_at timestamp with time zone,
  actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  actor_name text,
  reason text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT prospect_privacy_requests_env_check
    CHECK (environment IN ('development', 'production')),
  CONSTRAINT prospect_privacy_requests_type_check
    CHECK (request_type IN (
      'access',
      'correction',
      'marketing_withdrawal',
      'inquiry_withdrawal',
      'personal_data_deletion'
    )),
  CONSTRAINT prospect_privacy_requests_status_check
    CHECK (status IN (
      'received',
      'verification_pending',
      'verified',
      'in_progress',
      'completed',
      'declined'
    ))
);

CREATE INDEX IF NOT EXISTS prospect_privacy_requests_env_inquiry_idx
  ON prospect_privacy_requests (environment, inquiry_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS prospect_privacy_requests_env_status_idx
  ON prospect_privacy_requests (environment, status, updated_at DESC);
