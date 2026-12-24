-- PRODUCTION DEPLOYMENT: migrations 0013 then 0014, all or nothing. Do not edit: a test compares it with the sources.
-- Requires explicit owner authorization. Read docs/production-privacy-release-runbook.md first.
-- Run the WHOLE file as one script. It runs only once, and only in a database named neondb that matches the
-- reviewed baseline, including NO rows in sales_inquiries or sales_inquiry_audit.
-- The migration text between the pbc_m0013 and pbc_m0014 markers is byte-for-byte the reviewed source:
--   0013 sha256 95a955c2b9c79db030526bb185d2b1aa75656a02a094143808a3ddfd4f0d07a6
--   0014 sha256 23b4224bd0893c54d20c1d478876783f11782a0dfad5bd86881a82707182f8fd
-- Everything is inside ONE statement, so it stays atomic even if a console ignored BEGIN/COMMIT.
BEGIN;
DO $pbc_deploy$
DECLARE
  v_new_cols text[] := ARRAY['original_marketing_consent','marketing_consent_withdrawn_at','marketing_consent_withdrawn_by_user_id','marketing_consent_withdrawn_by_name','marketing_consent_withdrawal_reason','inquiry_withdrawn_at','inquiry_withdrawal_effective_at','inquiry_withdrawn_by_user_id','inquiry_withdrawn_by_name','inquiry_withdrawal_verification_method','inquiry_withdrawal_reason','inquiry_reopened_at','marketing_reconsented_at','email_corrected_at'];
  v_tables text[] := ARRAY['billing_audit_logs','billing_checkout_intents','billing_launch_state','billing_operations','billing_plans','billing_price_versions','billing_pricing_agreements','billing_provider_events','billing_reconciliation','billing_sandbox_workspaces','billing_stripe_prices','billing_webhook_failures','billing_workspace_subscriptions','external_tenant_reservations','locations','login_events','managed_pricebook_items','notification_delivery_events','notification_outbox','notification_preferences','notification_suppression_list','platform_audit_logs','platform_bootstrap_grants','platform_connection_health','platform_settings','platform_support_sessions','promotional_audit_log','promotional_campaign_versions','promotional_campaigns','promotional_enrollments','promotional_provider_mappings','promotional_reinstatement_audit','promotional_transition_previews','public_inquiry_rate_limits','push_history','quotes','sales_inquiries','sales_inquiry_audit','session','settings','tenant_labor_rates','tenants','user_tenant_access','users','workspace_invitations','workspace_memberships','workspace_tenant_drafts','workspaces'];
  v_new_tables text[] := ARRAY['marketing_consent_suppressions','prospect_privacy_requests','consent_lifecycle_events','marketing_reconsent_records','marketing_export_reconciliations','marketing_recovery_holds'];
  v_before jsonb;
  v_after jsonb;
  v_count bigint;
  v_funcs text[] := ARRAY['enforce_marketing_consent_suppression','protect_marketing_consent_suppressions','protect_consent_evidence','require_reconsent_evidence','guard_withdrawn_inquiry_pipeline','suppress_marketing_email','suppress_marketing_on_inquiry_withdrawal','protect_marketing_on_email_change','withhold_consent_for_unconfirmed_corrected_address','preserve_original_consent_evidence','consent_lifecycle_0014_installed'];
  v_outside_before text[];
  v_outside_after text[];
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);
  -- For this transaction only. Unqualified names in the migrations resolve to public; pg_temp is listed last so a
  -- temporary object cannot shadow an application table. (pg_catalog is always searched first implicitly.)
  PERFORM set_config('search_path', 'public, pg_temp', true);

  -- ── Preconditions (read only) ─────────────────────────────────────────
  IF current_database() IS DISTINCT FROM 'neondb' THEN
    RAISE EXCEPTION 'precondition_failed: wrong database (expected neondb, connected to %)', current_database();
  END IF;
  IF current_schema() IS DISTINCT FROM 'public' OR NOT has_schema_privilege('public', 'CREATE') THEN
    RAISE EXCEPTION 'precondition_failed: schema resolution (public is not the schema where objects would be created)';
  END IF;
  -- The empty-table checks below need a fresh snapshot after the locks are taken.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'precondition_failed: transaction isolation must be read committed';
  END IF;
  IF current_setting('server_version_num')::int < 110000 THEN
    RAISE EXCEPTION 'precondition_failed: PostgreSQL 11 or newer is required';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgenabled = 'O' AND t.tgtype = 27 AND (t.tgname::text, t.tgrelid, md5(p.prosrc)) IN (
        ('trg_platform_audit_logs_immutable', to_regclass('public.platform_audit_logs'), '849d8116a415fd3995bf336362022d21'),
        ('trg_billing_audit_logs_immutable', to_regclass('public.billing_audit_logs'), '1baaaed2677137fcbd86dab1dc8be3f1'))) <> 2 THEN
    RAISE EXCEPTION 'precondition_failed: migration 0012 audit protections are missing, disabled or changed';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_new_tables) n WHERE to_regclass('public.' || n) IS NOT NULL)
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'sales_inquiries' AND column_name = ANY (v_new_cols))
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY (v_funcs)) THEN
    RAISE EXCEPTION 'precondition_failed: 0013 or 0014 objects already exist (already applied, or published first)';
  END IF;
  IF (SELECT array_agg(tablename::text ORDER BY tablename::text COLLATE "C") FROM pg_tables WHERE schemaname = 'public')
     IS DISTINCT FROM v_tables THEN
    RAISE EXCEPTION 'precondition_failed: the set of public tables is not the expected 48';
  END IF;
  IF (SELECT md5(string_agg(column_name||':'||data_type||':'||is_nullable, ',' ORDER BY column_name COLLATE "C"))
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_inquiries')
     IS DISTINCT FROM 'e5a1c56d7d707613586fa927fbbb6a7d' THEN
    RAISE EXCEPTION 'precondition_failed: unexpected columns on sales_inquiries';
  END IF;
  IF (SELECT md5(string_agg(column_name||':'||data_type||':'||is_nullable, ',' ORDER BY column_name COLLATE "C"))
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_inquiry_audit')
     IS DISTINCT FROM '68110ca4bd8af487d019dfd87a28aeee' THEN
    RAISE EXCEPTION 'precondition_failed: unexpected columns on sales_inquiry_audit';
  END IF;
  IF (SELECT md5(string_agg(column_name||':'||data_type||':'||is_nullable, ',' ORDER BY column_name COLLATE "C"))
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users')
     IS DISTINCT FROM 'e451c80062583fd433bc58f7c53360fb' THEN
    RAISE EXCEPTION 'precondition_failed: unexpected columns on users';
  END IF;

  -- Hold writers still so the before/after comparison is exact.
  LOCK TABLE public.sales_inquiries IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.sales_inquiry_audit, public.platform_audit_logs, public.billing_audit_logs IN SHARE MODE;
  -- The reviewed production baseline has no prospect records. Checked under the locks, so none can arrive.
  IF EXISTS (SELECT 1 FROM public.sales_inquiries) THEN
    RAISE EXCEPTION 'precondition_failed: sales_inquiries is not empty';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_inquiry_audit) THEN
    RAISE EXCEPTION 'precondition_failed: sales_inquiry_audit is not empty';
  END IF;
  v_outside_before := (SELECT coalesce(array_agg(o.id), '{}') FROM (
        SELECT relnamespace AS ns, 'relation ' || oid AS id FROM pg_class
        UNION ALL SELECT pronamespace, 'function ' || oid FROM pg_proc
        UNION ALL SELECT typnamespace, 'type ' || oid FROM pg_type) o
      JOIN pg_namespace n ON n.oid = o.ns
     WHERE n.nspname <> 'public' AND n.nspname !~ '^pg_toast' AND (n.nspname !~ '^pg_temp' OR n.oid = pg_my_temp_schema()));
  v_before := jsonb_build_object(
    'inquiries', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s) - v_new_cols)::text AS x FROM public.sales_inquiries s) q),
    'inquiry_audit', (SELECT count(*) FROM public.sales_inquiry_audit),
    'platform_audit', (SELECT count(*) FROM public.platform_audit_logs),
    'billing_audit', (SELECT count(*) FROM public.billing_audit_logs));

  -- ── Migration 0013 ────────────────────────────────────────────────────
  EXECUTE $pbc_m0013$-- Phase 6G.12F.5 / 6G.12F.5A — Gate A Prospect Privacy Controls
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
$pbc_m0013$;

  -- ── Migration 0014 ────────────────────────────────────────────────────
  EXECUTE $pbc_m0014$-- Phase 6G.12F.5H — Consent lifecycle enforcement. Requires 0013.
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
$pbc_m0014$;

  -- ── Postconditions (any failure undoes everything) ────────────────────
  IF (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid) IN (
        ('trg_platform_audit_logs_immutable', to_regclass('public.platform_audit_logs')),
        ('trg_billing_audit_logs_immutable', to_regclass('public.billing_audit_logs')),
        ('trg_sales_inquiries_marketing_suppression', to_regclass('public.sales_inquiries')),
        ('trg_marketing_consent_suppressions_no_delete', to_regclass('public.marketing_consent_suppressions')),
        ('trg_consent_lifecycle_events_append_only', to_regclass('public.consent_lifecycle_events')),
        ('trg_marketing_reconsent_records_append_only', to_regclass('public.marketing_reconsent_records')),
        ('trg_marketing_suppression_requires_reconsent', to_regclass('public.marketing_consent_suppressions')),
        ('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries')),
        ('trg_sales_inquiries_withdrawal_suppresses', to_regclass('public.sales_inquiries')),
        ('trg_sales_inquiries_email_change_protection', to_regclass('public.sales_inquiries')),
        ('trg_sales_inquiries_pending_address_consent', to_regclass('public.sales_inquiries')),
        ('trg_sales_inquiries_original_consent_evidence', to_regclass('public.sales_inquiries')))) <> 12 THEN
    RAISE EXCEPTION 'postcondition_failed: the 12 protective triggers are not all enabled';
  END IF;
  IF to_regprocedure('public.consent_lifecycle_0014_installed()') IS NULL THEN
    RAISE EXCEPTION 'postcondition_failed: completion marker missing';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
       AND table_name = 'sales_inquiries' AND column_name = ANY (v_new_cols)) <> 14 THEN
    RAISE EXCEPTION 'postcondition_failed: new inquiry columns missing';
  END IF;
  IF (SELECT count(*) FROM pg_tables WHERE schemaname = 'public') <> 54 THEN
    RAISE EXCEPTION 'postcondition_failed: expected 54 public tables';
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY (v_funcs)) <> 11 THEN
    RAISE EXCEPTION 'postcondition_failed: the 11 new functions are not all in the public schema';
  END IF;
  v_outside_after := (SELECT coalesce(array_agg(o.id), '{}') FROM (
        SELECT relnamespace AS ns, 'relation ' || oid AS id FROM pg_class
        UNION ALL SELECT pronamespace, 'function ' || oid FROM pg_proc
        UNION ALL SELECT typnamespace, 'type ' || oid FROM pg_type) o
      JOIN pg_namespace n ON n.oid = o.ns
     WHERE n.nspname <> 'public' AND n.nspname !~ '^pg_toast' AND (n.nspname !~ '^pg_temp' OR n.oid = pg_my_temp_schema()));
  IF EXISTS (SELECT unnest(v_outside_after) EXCEPT SELECT unnest(v_outside_before)) THEN
    RAISE EXCEPTION 'postcondition_failed: objects were created outside the public schema';
  END IF;
  EXECUTE 'SELECT count(*) FROM public.marketing_consent_suppressions' INTO v_count;
  IF v_count <> 0 THEN RAISE EXCEPTION 'postcondition_failed: unexpected backfill impact in marketing_consent_suppressions'; END IF;
  EXECUTE 'SELECT count(*) FROM public.prospect_privacy_requests' INTO v_count;
  IF v_count <> 0 THEN RAISE EXCEPTION 'postcondition_failed: unexpected backfill impact in prospect_privacy_requests'; END IF;
  EXECUTE 'SELECT count(*) FROM public.consent_lifecycle_events' INTO v_count;
  IF v_count <> 0 THEN RAISE EXCEPTION 'postcondition_failed: unexpected backfill impact in consent_lifecycle_events'; END IF;
  EXECUTE 'SELECT count(*) FROM public.marketing_reconsent_records' INTO v_count;
  IF v_count <> 0 THEN RAISE EXCEPTION 'postcondition_failed: unexpected backfill impact in marketing_reconsent_records'; END IF;
  EXECUTE 'SELECT count(*) FROM public.marketing_export_reconciliations' INTO v_count;
  IF v_count <> 0 THEN RAISE EXCEPTION 'postcondition_failed: unexpected backfill impact in marketing_export_reconciliations'; END IF;
  EXECUTE 'SELECT count(*) FROM public.marketing_recovery_holds' INTO v_count;
  IF v_count <> 0 THEN RAISE EXCEPTION 'postcondition_failed: unexpected backfill impact in marketing_recovery_holds'; END IF;
  v_after := jsonb_build_object(
    'inquiries', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s) - v_new_cols)::text AS x FROM public.sales_inquiries s) q),
    'inquiry_audit', (SELECT count(*) FROM public.sales_inquiry_audit),
    'platform_audit', (SELECT count(*) FROM public.platform_audit_logs),
    'billing_audit', (SELECT count(*) FROM public.billing_audit_logs));
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'postcondition_failed: existing inquiry or audit data changed';
  END IF;
  RAISE NOTICE 'pbc_deploy_ok';
END
$pbc_deploy$;
COMMIT;
