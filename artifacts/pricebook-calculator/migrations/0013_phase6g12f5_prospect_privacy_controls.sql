-- Phase 6G.12F.5 / 6G.12F.5A — Gate A Prospect Privacy Controls
-- (Cross-Inquiry Marketing Suppression & Privacy Request Fulfillment Integrity)
-- Forward-only, strictly additive, idempotent migration.
-- Preserves all existing inquiry rows, original consent timestamps, and disclosure versions untouched.
-- Never fabricates historical consent or withdrawal timestamps.
-- Does not modify permanent audit tables or migration 0012 immutability triggers.
-- Does not conflate marketing withdrawal with transactional bounce/complaint notification_suppression_list.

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

-- 1b. Explicit inquiry (privacy) withdrawal evidence, independent of sales pipeline outcomes.
-- No backfill: existing 'lost' or 'withdrawn' opportunities are NOT classified as privacy withdrawals.
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_withdrawn_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_withdrawal_effective_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_withdrawn_by_user_id integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_withdrawn_by_name text;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_withdrawal_verification_method text;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_withdrawal_reason text;

-- 2. Environment-scoped cross-inquiry marketing consent suppression table
-- Keyed by (environment, SHA-256 of normalized lowercase trimmed email).
-- Strictly isolated by environment; never stores plaintext email; separate from transactional notification_suppression_list.
CREATE TABLE IF NOT EXISTS marketing_consent_suppressions (
  id serial PRIMARY KEY,
  environment text NOT NULL,
  email_hash text NOT NULL,
  suppressed_at timestamp with time zone NOT NULL DEFAULT now(),
  actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  actor_name text,
  reason text NOT NULL,
  source_inquiry_id integer REFERENCES sales_inquiries(id) ON DELETE SET NULL,
  reconsented_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT marketing_consent_suppressions_env_check
    CHECK (environment IN ('development', 'production')),
  CONSTRAINT marketing_consent_suppressions_env_email_uniq
    UNIQUE (environment, email_hash)
);

CREATE INDEX IF NOT EXISTS marketing_consent_suppressions_env_active_idx
  ON marketing_consent_suppressions (environment, email_hash)
  WHERE reconsented_at IS NULL;

-- 3. Environment-scoped prospect privacy request tracking table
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
  fulfillment_evidence jsonb,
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

ALTER TABLE prospect_privacy_requests
  ADD COLUMN IF NOT EXISTS fulfillment_evidence jsonb;

CREATE INDEX IF NOT EXISTS prospect_privacy_requests_env_inquiry_idx
  ON prospect_privacy_requests (environment, inquiry_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS prospect_privacy_requests_env_status_idx
  ON prospect_privacy_requests (environment, status, updated_at DESC);

-- 4. Database-enforced marketing suppression (holds for ANY application version, including rollbacks).
-- NOTE: Replit publishing does NOT copy functions or triggers. This file must be applied to each
-- persistent database explicitly; the application reports the schema as 'partial' until it is.
-- Email normalization mirrors the application (trim + lowercase); the advisory lock key matches
-- server/salesInquiries.ts so submissions and withdrawals serialize.
CREATE OR REPLACE FUNCTION enforce_marketing_consent_suppression()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_hash text;
  v_sup record;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.marketing_consent IS NOT TRUE THEN
    RETURN NEW;
  END IF;

  v_hash := encode(sha256(convert_to(lower(btrim(NEW.business_email, E' \t\n\r\f\x0B')), 'UTF8')), 'hex');
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtext('marketing_suppression:' || NEW.environment || ':' || v_hash));
  END IF;

  SELECT suppressed_at, actor_user_id, actor_name INTO v_sup
    FROM marketing_consent_suppressions
   WHERE environment = NEW.environment AND email_hash = v_hash AND reconsented_at IS NULL;

  IF FOUND THEN
    NEW.original_marketing_consent := COALESCE(NEW.original_marketing_consent, NEW.marketing_consent);
    NEW.marketing_consent := FALSE;
    NEW.marketing_consent_withdrawn_at := COALESCE(NEW.marketing_consent_withdrawn_at, v_sup.suppressed_at);
    NEW.marketing_consent_withdrawn_by_user_id := COALESCE(NEW.marketing_consent_withdrawn_by_user_id, v_sup.actor_user_id);
    NEW.marketing_consent_withdrawn_by_name := COALESCE(NEW.marketing_consent_withdrawn_by_name, v_sup.actor_name);
    NEW.marketing_consent_withdrawal_reason :=
      COALESCE(NEW.marketing_consent_withdrawal_reason, 'Suppressed by active environment marketing withdrawal');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sales_inquiries_marketing_suppression ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_marketing_suppression
  BEFORE INSERT OR UPDATE OF marketing_consent, business_email, environment ON sales_inquiries
  FOR EACH ROW
  EXECUTE FUNCTION enforce_marketing_consent_suppression();

-- Suppression rows are durable: deleting one would silently restore marketing eligibility.
CREATE OR REPLACE FUNCTION protect_marketing_consent_suppressions()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'marketing_suppression_protected: suppression records cannot be deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_marketing_consent_suppressions_no_delete ON marketing_consent_suppressions;
CREATE TRIGGER trg_marketing_consent_suppressions_no_delete
  BEFORE DELETE ON marketing_consent_suppressions
  FOR EACH ROW
  EXECUTE FUNCTION protect_marketing_consent_suppressions();
