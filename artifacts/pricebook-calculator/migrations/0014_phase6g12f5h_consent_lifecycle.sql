-- Phase 6G.12F.5H — Consent lifecycle enforcement. Requires 0013.
-- Forward-only, additive, idempotent. Does not modify 0012 or 0013 objects.
-- Replit publishing does NOT copy functions or triggers: apply this file explicitly to each persistent database.

-- 1. New state columns. Withdrawal and reconsent never erase earlier evidence.
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS inquiry_reopened_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS marketing_reconsented_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS email_corrected_at timestamp with time zone;

-- 2. Append-only, privacy-minimized lifecycle evidence (no plaintext email; no FKs so history is never rewritten).
CREATE TABLE IF NOT EXISTS consent_lifecycle_events (
  id serial PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  inquiry_id integer,
  event_type text NOT NULL CHECK (event_type IN (
    'inquiry_withdrawn', 'inquiry_reopened', 'marketing_withdrawn', 'marketing_reconsented',
    'email_corrected', 'suppressions_restored')),
  actor_user_id integer,
  actor_name text,
  reason text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS marketing_reconsent_records (
  id serial PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  email_hash text NOT NULL,
  inquiry_id integer NOT NULL,
  consented_at timestamp with time zone NOT NULL,
  disclosure_version text NOT NULL,
  verification_method text NOT NULL CHECK (verification_method IN ('email_reply_verified', 'owner_direct_verification')),
  request_channel text NOT NULL CHECK (request_channel IN ('email_from_address', 'signed_written_request')),
  request_reference text NOT NULL,
  consent_scope text NOT NULL CHECK (consent_scope = 'email_marketing'),
  consent_event text NOT NULL CHECK (consent_event IN ('reconsent_after_withdrawal', 'fresh_consent_corrected_address')),
  -- The application only writes 'owner_attested'. Recipient confirmation is not implemented.
  verification_level text NOT NULL DEFAULT 'owner_attested'
    CHECK (verification_level IN ('owner_attested', 'recipient_confirmed')),
  actor_user_id integer,
  actor_name text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_reconsent_records_env_hash_idx
  ON marketing_reconsent_records (environment, email_hash);

CREATE TABLE IF NOT EXISTS marketing_export_reconciliations (
  id serial PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  manifest_digest text NOT NULL,
  entry_count integer NOT NULL,
  restored_count integer NOT NULL DEFAULT 0,
  actor_user_id integer,
  actor_name text,
  reason text NOT NULL,
  approved_at timestamp with time zone NOT NULL DEFAULT now()
);

-- A detected or declared restore discrepancy. An open hold blocks marketing exports until the owner reconciles.
-- This is an additional latch only: a later restore can remove it, so the owner's recovery file is still required.
CREATE TABLE IF NOT EXISTS marketing_recovery_holds (
  id serial PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  source text NOT NULL CHECK (source IN ('missing_suppressions', 'owner_declared_restore')),
  missing_hashes jsonb NOT NULL DEFAULT '[]'::jsonb,
  detected_at timestamp with time zone NOT NULL DEFAULT now(),
  resolved_at timestamp with time zone,
  resolved_by_user_id integer
);

CREATE OR REPLACE FUNCTION protect_consent_evidence()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'consent_evidence_immutable: % rows cannot be changed or deleted', TG_TABLE_NAME;
END;
$$;
DROP TRIGGER IF EXISTS trg_consent_lifecycle_events_append_only ON consent_lifecycle_events;
CREATE TRIGGER trg_consent_lifecycle_events_append_only
  BEFORE UPDATE OR DELETE ON consent_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION protect_consent_evidence();
DROP TRIGGER IF EXISTS trg_marketing_reconsent_records_append_only ON marketing_reconsent_records;
CREATE TRIGGER trg_marketing_reconsent_records_append_only
  BEFORE UPDATE OR DELETE ON marketing_reconsent_records
  FOR EACH ROW EXECUTE FUNCTION protect_consent_evidence();

-- 3. A suppression can only be lifted when reconsent evidence newer than the suppression exists.
CREATE OR REPLACE FUNCTION require_reconsent_evidence()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reconsented_at IS NOT NULL AND NEW.reconsented_at IS DISTINCT FROM OLD.reconsented_at
     AND NOT EXISTS (
       SELECT 1 FROM marketing_reconsent_records r
        WHERE r.environment = OLD.environment AND r.email_hash = OLD.email_hash
          AND r.consented_at >= OLD.suppressed_at) THEN
    RAISE EXCEPTION 'reconsent_evidence_required: suppression cannot be lifted without verified reconsent';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_marketing_suppression_requires_reconsent ON marketing_consent_suppressions;
CREATE TRIGGER trg_marketing_suppression_requires_reconsent
  BEFORE UPDATE OF reconsented_at ON marketing_consent_suppressions
  FOR EACH ROW EXECUTE FUNCTION require_reconsent_evidence();

-- 4. Withdrawn inquiries cannot move in the pipeline except through an explicit reopen (any app version).
CREATE OR REPLACE FUNCTION guard_withdrawn_inquiry_pipeline()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.inquiry_withdrawn_at IS NOT NULL
     AND (OLD.inquiry_reopened_at IS NULL OR OLD.inquiry_reopened_at < OLD.inquiry_withdrawn_at)
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.qualification_status IS DISTINCT FROM OLD.qualification_status)
     AND NOT (NEW.inquiry_reopened_at IS DISTINCT FROM OLD.inquiry_reopened_at
              AND NEW.inquiry_reopened_at >= OLD.inquiry_withdrawn_at) THEN
    RAISE EXCEPTION 'inquiry_withdrawn_pipeline_locked: reopen the inquiry first';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_withdrawn_pipeline_guard ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_withdrawn_pipeline_guard
  BEFORE UPDATE OF status, qualification_status ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION guard_withdrawn_inquiry_pipeline();

-- Shared helper: suppress every record of one normalized email in one environment.
CREATE OR REPLACE FUNCTION suppress_marketing_email(
  p_environment text, p_email text, p_inquiry_id integer, p_user_id integer, p_name text, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_norm text := lower(btrim(p_email, E' \t\n\r\f\x0B'));
  v_hash text := encode(sha256(convert_to(v_norm, 'UTF8')), 'hex');
BEGIN
  INSERT INTO marketing_consent_suppressions AS s
    (environment, email_hash, actor_user_id, actor_name, reason, source_inquiry_id)
  VALUES (p_environment, v_hash, p_user_id, p_name, p_reason, p_inquiry_id)
  ON CONFLICT (environment, email_hash) DO UPDATE
    SET suppressed_at = now(), reconsented_at = NULL, actor_user_id = EXCLUDED.actor_user_id,
        actor_name = EXCLUDED.actor_name, reason = EXCLUDED.reason, updated_at = now()
    WHERE s.reconsented_at IS NOT NULL;

  UPDATE sales_inquiries
     SET original_marketing_consent = COALESCE(original_marketing_consent, marketing_consent),
         marketing_consent = FALSE,
         marketing_reconsented_at = NULL,
         marketing_consent_withdrawn_at = COALESCE(marketing_consent_withdrawn_at, now()),
         marketing_consent_withdrawn_by_user_id = COALESCE(marketing_consent_withdrawn_by_user_id, p_user_id),
         marketing_consent_withdrawn_by_name = COALESCE(marketing_consent_withdrawn_by_name, p_name),
         marketing_consent_withdrawal_reason = COALESCE(marketing_consent_withdrawal_reason, p_reason)
   WHERE environment = p_environment AND lower(btrim(business_email)) = v_norm
     AND (marketing_consent IS TRUE OR marketing_consent_withdrawn_at IS NULL OR marketing_reconsented_at IS NOT NULL);
END;
$$;

-- 5. Recording an inquiry withdrawal always suppresses marketing for that address.
CREATE OR REPLACE FUNCTION suppress_marketing_on_inquiry_withdrawal()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.inquiry_withdrawn_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.inquiry_withdrawn_at IS DISTINCT FROM OLD.inquiry_withdrawn_at) THEN
    PERFORM suppress_marketing_email(NEW.environment, NEW.business_email, NEW.id,
      NEW.inquiry_withdrawn_by_user_id, NEW.inquiry_withdrawn_by_name, 'Inquiry withdrawn');
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_withdrawal_suppresses ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_withdrawal_suppresses
  AFTER INSERT OR UPDATE OF inquiry_withdrawn_at ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION suppress_marketing_on_inquiry_withdrawal();

-- 6. An email change never carries consent to the new address, and carries suppression with it.
CREATE OR REPLACE FUNCTION protect_marketing_on_email_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old text := lower(btrim(OLD.business_email, E' \t\n\r\f\x0B'));
  v_new text := lower(btrim(NEW.business_email, E' \t\n\r\f\x0B'));
  v_old_suppressed boolean;
  v_new_suppressed boolean;
BEGIN
  IF v_old = v_new THEN
    RETURN NEW;
  END IF;
  v_old_suppressed := EXISTS (
    SELECT 1 FROM marketing_consent_suppressions
     WHERE environment = OLD.environment AND reconsented_at IS NULL
       AND email_hash = encode(sha256(convert_to(v_old, 'UTF8')), 'hex'));
  IF v_old_suppressed THEN
    PERFORM suppress_marketing_email(NEW.environment, v_new, NEW.id, NULL, NULL,
      'Suppression carried to corrected email address');
  END IF;
  v_new_suppressed := v_old_suppressed OR EXISTS (
    SELECT 1 FROM marketing_consent_suppressions
     WHERE environment = NEW.environment AND reconsented_at IS NULL
       AND email_hash = encode(sha256(convert_to(v_new, 'UTF8')), 'hex'));

  NEW.original_marketing_consent := COALESCE(NEW.original_marketing_consent, OLD.marketing_consent);
  NEW.marketing_consent := FALSE;
  NEW.marketing_reconsented_at := NULL;
  NEW.email_corrected_at := now();
  IF v_new_suppressed THEN
    NEW.marketing_consent_withdrawn_at := COALESCE(NEW.marketing_consent_withdrawn_at, now());
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_email_change_protection ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_email_change_protection
  BEFORE UPDATE OF business_email ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION protect_marketing_on_email_change();

-- 7. While a corrected address awaits fresh consent, a new submission cannot make it marketable.
--    Runs after the 0013 suppression trigger (name order), which already holds the address lock.
CREATE OR REPLACE FUNCTION withhold_consent_for_unconfirmed_corrected_address()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_norm text := lower(btrim(NEW.business_email, E' \t\n\r\f\x0B'));
BEGIN
  IF NEW.marketing_consent IS TRUE
     AND EXISTS (SELECT 1 FROM sales_inquiries
                  WHERE environment = NEW.environment AND lower(btrim(business_email)) = v_norm
                    AND email_corrected_at IS NOT NULL AND marketing_reconsented_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM sales_inquiries
                      WHERE environment = NEW.environment AND lower(btrim(business_email)) = v_norm
                        AND marketing_consent IS TRUE) THEN
    NEW.original_marketing_consent := COALESCE(NEW.original_marketing_consent, NEW.marketing_consent);
    NEW.marketing_consent := FALSE;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_pending_address_consent ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_pending_address_consent
  BEFORE INSERT ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION withhold_consent_for_unconfirmed_corrected_address();

-- 8. Original consent evidence can be filled once, never overwritten.
CREATE OR REPLACE FUNCTION preserve_original_consent_evidence()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.original_marketing_consent IS NOT NULL AND NEW.original_marketing_consent IS DISTINCT FROM OLD.original_marketing_consent)
     OR (OLD.consent_recorded_at IS NOT NULL AND NEW.consent_recorded_at IS DISTINCT FROM OLD.consent_recorded_at)
     OR (OLD.disclosure_version IS NOT NULL AND NEW.disclosure_version IS DISTINCT FROM OLD.disclosure_version) THEN
    RAISE EXCEPTION 'consent_evidence_immutable: original consent evidence cannot be overwritten';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_original_consent_evidence ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_original_consent_evidence
  BEFORE UPDATE OF original_marketing_consent, consent_recorded_at, disclosure_version ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION preserve_original_consent_evidence();

-- 9. Apply the new rule to inquiries already explicitly withdrawn under 0013.
--    Timestamps record when suppression was applied; no historical consent evidence is changed.
--    Addresses that already have any suppression record are left untouched (safe to rerun).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT i.id, i.environment, i.business_email, i.inquiry_withdrawn_by_user_id, i.inquiry_withdrawn_by_name
      FROM sales_inquiries i
     WHERE i.inquiry_withdrawn_at IS NOT NULL
       AND (i.inquiry_reopened_at IS NULL OR i.inquiry_reopened_at < i.inquiry_withdrawn_at)
       AND NOT EXISTS (
         SELECT 1 FROM marketing_consent_suppressions s
          WHERE s.environment = i.environment
            AND s.email_hash = encode(sha256(convert_to(lower(btrim(i.business_email, E' \t\n\r\f\x0B')), 'UTF8')), 'hex'))
  LOOP
    PERFORM suppress_marketing_email(r.environment, r.business_email, r.id,
      r.inquiry_withdrawn_by_user_id, r.inquiry_withdrawn_by_name,
      'Applied by migration 0014: inquiry previously withdrawn');
  END LOOP;
END;
$$;

-- 10. Completion marker. Keep LAST: without it the application treats 0014 as partial and fails closed.
CREATE OR REPLACE FUNCTION consent_lifecycle_0014_installed()
RETURNS integer LANGUAGE sql AS 'SELECT 1';
