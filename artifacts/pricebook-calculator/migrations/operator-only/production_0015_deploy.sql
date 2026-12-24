-- PRODUCTION DEPLOYMENT: migration 0015 only, all or nothing. Do not edit: a test compares it with the source.
-- Requires explicit owner authorization. Read docs/migration-0015-runbook.md first.
-- Run the WHOLE file as one script. It contains no BEGIN/COMMIT: it is ONE statement, so it is atomic.
-- It runs only once, and only in a database named neondb that matches the post-0014 baseline.
-- Existing inquiries are preserved and compared before and after; any number of them is accepted.
-- The migration text between the pbc_m0015 markers is byte-for-byte the reviewed source:
--   0015 sha256 b3fb3c6c608932d39c6cb00ae6035d5e1a550e69b3fdebc2a91dbc3e9df63ecb
DO $pbc_deploy$
DECLARE
  v_tables text[] := ARRAY['billing_audit_logs','billing_checkout_intents','billing_launch_state','billing_operations','billing_plans','billing_price_versions','billing_pricing_agreements','billing_provider_events','billing_reconciliation','billing_sandbox_workspaces','billing_stripe_prices','billing_webhook_failures','billing_workspace_subscriptions','consent_lifecycle_events','external_tenant_reservations','locations','login_events','managed_pricebook_items','marketing_consent_suppressions','marketing_export_reconciliations','marketing_reconsent_records','marketing_recovery_holds','notification_delivery_events','notification_outbox','notification_preferences','notification_suppression_list','platform_audit_logs','platform_bootstrap_grants','platform_connection_health','platform_settings','platform_support_sessions','promotional_audit_log','promotional_campaign_versions','promotional_campaigns','promotional_enrollments','promotional_provider_mappings','promotional_reinstatement_audit','promotional_transition_previews','prospect_privacy_requests','public_inquiry_rate_limits','push_history','quotes','sales_inquiries','sales_inquiry_audit','session','settings','tenant_labor_rates','tenants','user_tenant_access','users','workspace_invitations','workspace_memberships','workspace_tenant_drafts','workspaces'];
  v_new_tables text[] := ARRAY['public_inquiry_channels','inquiry_test_classification_events','inquiry_test_record_submissions'];
  v_new_cols text[] := ARRAY['is_test_record','test_classified_at','test_classified_by_user_id','test_classified_by_name','test_classification_reason'];
  v_funcs text[] := ARRAY['enforce_inquiry_channel_open','protect_inquiry_governance_rows','guard_test_record_commercial_use','guard_test_record_enrollment','inquiry_governance_0015_installed'];
  v_before jsonb;
  v_after jsonb;
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);
  PERFORM set_config('search_path', 'public, pg_temp', true);

  -- ── Preconditions (read only) ─────────────────────────────────────────
  IF current_database() IS DISTINCT FROM 'neondb' THEN
    RAISE EXCEPTION 'precondition_failed: wrong database (expected neondb, connected to %)', current_database();
  END IF;
  IF current_schema() IS DISTINCT FROM 'public' OR NOT has_schema_privilege('public', 'CREATE') THEN
    RAISE EXCEPTION 'precondition_failed: schema resolution (public is not the schema where objects would be created)';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'precondition_failed: transaction isolation must be read committed';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_new_tables) n WHERE to_regclass('public.' || n) IS NOT NULL)
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'sales_inquiries' AND column_name = ANY (v_new_cols))
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY (v_funcs)) THEN
    RAISE EXCEPTION 'precondition_failed: 0015 objects already exist (already applied, or published first)';
  END IF;
  IF (SELECT array_agg(tablename::text ORDER BY tablename::text COLLATE "C") FROM pg_tables WHERE schemaname = 'public')
     IS DISTINCT FROM v_tables THEN
    RAISE EXCEPTION 'precondition_failed: the set of public tables is not the expected 54';
  END IF;
  IF (SELECT md5(string_agg(column_name||':'||data_type||':'||is_nullable, ',' ORDER BY column_name COLLATE "C"))
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_inquiries')
     IS DISTINCT FROM 'a4e02ec8b59c8aed5370d5942fa16a7b' THEN
    RAISE EXCEPTION 'precondition_failed: unexpected columns on sales_inquiries';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid, t.tgtype::int, md5(replace(p.prosrc, chr(13), ''))) IN (
        ('trg_billing_audit_logs_immutable', to_regclass('public.billing_audit_logs'), 27, '1baaaed2677137fcbd86dab1dc8be3f1'),
        ('trg_consent_lifecycle_events_append_only', to_regclass('public.consent_lifecycle_events'), 27, 'c52b5cddf46cecbd0548019d2d1f015a'),
        ('trg_marketing_consent_suppressions_no_delete', to_regclass('public.marketing_consent_suppressions'), 11, '89d7c8778238b2aec8a0e6220c404a6f'),
        ('trg_marketing_reconsent_records_append_only', to_regclass('public.marketing_reconsent_records'), 27, 'c52b5cddf46cecbd0548019d2d1f015a'),
        ('trg_marketing_suppression_requires_reconsent', to_regclass('public.marketing_consent_suppressions'), 19, '7d47718ae1a387fb06153caec7e136b3'),
        ('trg_platform_audit_logs_immutable', to_regclass('public.platform_audit_logs'), 27, '849d8116a415fd3995bf336362022d21'),
        ('trg_sales_inquiries_email_change_protection', to_regclass('public.sales_inquiries'), 19, '44d1e6602ed286ce9e93153214ad3a21'),
        ('trg_sales_inquiries_marketing_suppression', to_regclass('public.sales_inquiries'), 23, '9d48d043b971dc51899185bc00a55f62'),
        ('trg_sales_inquiries_original_consent_evidence', to_regclass('public.sales_inquiries'), 19, '12b852aac9144b5df064e11d12479e55'),
        ('trg_sales_inquiries_pending_address_consent', to_regclass('public.sales_inquiries'), 7, '74afbeb600ee1a5c69dc76631073ee36'),
        ('trg_sales_inquiries_withdrawal_suppresses', to_regclass('public.sales_inquiries'), 21, '0181298ba83fdf30646056dc6146e3f3'),
        ('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries'), 19, '682c116d573d051eea0b993680647742'))) <> 12 THEN
    RAISE EXCEPTION 'precondition_failed: 0012, 0013 or 0014 protections are missing, disabled or changed';
  END IF;

  IF to_regprocedure('public.consent_lifecycle_0014_installed()') IS NULL THEN
    RAISE EXCEPTION 'precondition_failed: the 0014 completion marker is missing';
  END IF;

  -- Hold writers still so the before/after comparison is exact.
  LOCK TABLE public.sales_inquiries IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.sales_inquiry_audit, public.platform_audit_logs, public.billing_audit_logs,
    public.prospect_privacy_requests, public.marketing_consent_suppressions, public.consent_lifecycle_events,
    public.billing_launch_state, public.promotional_campaigns, public.promotional_enrollments,
    public.notification_outbox IN SHARE MODE;
  -- Checked under the locks. Nothing here is ever changed by this script.
  IF (SELECT count(*) FROM public.billing_launch_state) <> 1
     OR EXISTS (SELECT 1 FROM public.billing_launch_state WHERE id <> 1
                 OR public_waitlist_open IS NOT FALSE OR public_registration_open IS NOT FALSE
                 OR customer_checkout_enabled IS NOT FALSE OR live_billing_enabled IS NOT FALSE
                 OR production_enforcement_enabled IS NOT FALSE) THEN
    RAISE EXCEPTION 'precondition_failed: the Founding waitlist or a commercial launch setting is not closed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.promotional_campaigns WHERE campaign_key = 'founding-customer-2026') THEN
    RAISE EXCEPTION 'precondition_failed: the Founding Customer campaign is missing';
  END IF;
  v_before := jsonb_build_object(
    'inquiries', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s) - v_new_cols)::text AS x FROM public.sales_inquiries s) q),
    'sales_inquiry_audit', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.sales_inquiry_audit s) q),
    'platform_audit_logs', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.platform_audit_logs s) q),
    'billing_audit_logs', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.billing_audit_logs s) q),
    'prospect_privacy_requests', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.prospect_privacy_requests s) q),
    'marketing_consent_suppressions', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.marketing_consent_suppressions s) q),
    'consent_lifecycle_events', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.consent_lifecycle_events s) q),
    'billing_launch_state', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.billing_launch_state s) q),
    'promotional_campaigns', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.promotional_campaigns s) q),
    'promotional_enrollments', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.promotional_enrollments s) q),
    'notification_outbox', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.notification_outbox s) q));

  -- ── Migration 0015 ────────────────────────────────────────────────────
  EXECUTE $pbc_m0015$-- Phase 6G.12F.6A.2 — Independent public inquiry channels and test record classification. Requires 0014.
-- Forward-only, additive, idempotent. Does not modify 0012, 0013 or 0014 objects or any existing value.
-- Replit publishing does NOT copy functions or triggers: apply this file explicitly to each persistent database.

-- 1. Availability of the Enterprise and Consultant Partner channels. Founding Customer stays governed by
--    billing_launch_state.public_waitlist_open and the campaign. Every channel starts CLOSED.
CREATE TABLE IF NOT EXISTS public_inquiry_channels (
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  channel text NOT NULL CHECK (channel IN ('enterprise', 'consultant_partner')),
  is_open boolean NOT NULL DEFAULT false,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (environment, channel)
);
INSERT INTO public_inquiry_channels (environment, channel)
VALUES ('development', 'enterprise'), ('development', 'consultant_partner'),
       ('production', 'enterprise'), ('production', 'consultant_partner')
ON CONFLICT (environment, channel) DO NOTHING;

-- 2. Test record classification. Original inquiry and consent values are never changed by it.
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS is_test_record boolean NOT NULL DEFAULT false;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS test_classified_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS test_classified_by_user_id integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS test_classified_by_name text;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS test_classification_reason text;
ALTER TABLE sales_inquiries DROP CONSTRAINT IF EXISTS sales_inquiries_test_evidence_check;
ALTER TABLE sales_inquiries ADD CONSTRAINT sales_inquiries_test_evidence_check
  CHECK (NOT is_test_record OR (test_classified_at IS NOT NULL AND test_classification_reason IS NOT NULL));
CREATE INDEX IF NOT EXISTS sales_inquiries_env_test_idx
  ON sales_inquiries (environment, is_test_record, created_at DESC);

-- Permanent classification history (no FK, so history is never rewritten).
CREATE TABLE IF NOT EXISTS inquiry_test_classification_events (
  id serial PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  inquiry_id integer NOT NULL,
  action text NOT NULL CHECK (action IN ('classified', 'removed')),
  actor_user_id integer,
  actor_name text,
  reason text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inquiry_test_classification_events_env_idx
  ON inquiry_test_classification_events (environment, inquiry_id, id);

-- A later submission that matches a test record is kept here for the owner to review.
CREATE TABLE IF NOT EXISTS inquiry_test_record_submissions (
  id serial PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  inquiry_id integer NOT NULL REFERENCES sales_inquiries(id) ON DELETE CASCADE,
  submission jsonb NOT NULL,
  submitted_at timestamp with time zone NOT NULL DEFAULT now(),
  reviewed_at timestamp with time zone,
  reviewed_by_name text,
  review_note text
);
CREATE INDEX IF NOT EXISTS inquiry_test_record_submissions_env_idx
  ON inquiry_test_record_submissions (environment, inquiry_id, id);

-- 3. Database-enforced protections. They hold for every application version, including an older one.

-- A closed channel accepts nothing, duplicates included. FOR SHARE makes a concurrent closure wait for
-- submissions already in flight; every submission that starts after the closure commits is refused.
CREATE OR REPLACE FUNCTION enforce_inquiry_channel_open()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_open boolean;
BEGIN
  IF NEW.inquiry_type IN ('enterprise', 'consultant_partner') THEN
    SELECT is_open INTO v_open FROM public.public_inquiry_channels
     WHERE environment = NEW.environment AND channel = NEW.inquiry_type FOR SHARE;
    IF v_open IS NOT TRUE THEN
      RAISE EXCEPTION 'inquiry_channel_closed: % is not accepting submissions', NEW.inquiry_type;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_channel_open ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_channel_open
  BEFORE INSERT ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION enforce_inquiry_channel_open();

CREATE OR REPLACE FUNCTION protect_inquiry_governance_rows()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inquiry_governance_protected: % on % is not permitted', TG_OP, TG_TABLE_NAME;
END;
$$;
DROP TRIGGER IF EXISTS trg_public_inquiry_channels_no_delete ON public_inquiry_channels;
CREATE TRIGGER trg_public_inquiry_channels_no_delete
  BEFORE DELETE ON public_inquiry_channels
  FOR EACH ROW EXECUTE FUNCTION protect_inquiry_governance_rows();
DROP TRIGGER IF EXISTS trg_inquiry_test_events_append_only ON inquiry_test_classification_events;
CREATE TRIGGER trg_inquiry_test_events_append_only
  BEFORE UPDATE OR DELETE ON inquiry_test_classification_events
  FOR EACH ROW EXECUTE FUNCTION protect_inquiry_governance_rows();

-- A record with commercial activity cannot be classified; a classified record cannot be progressed or linked.
-- Privacy withdrawal does not change the stage, and an explicit reopen is still allowed.
CREATE OR REPLACE FUNCTION guard_test_record_commercial_use()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_test_record AND NOT OLD.is_test_record THEN
    IF NEW.linked_workspace_id IS NOT NULL OR NEW.linked_subscription_id IS NOT NULL
       OR NEW.status = 'won'
       OR NEW.qualification_status IN ('invited', 'enrollment_started', 'subscription_activated', 'active_customer')
       OR EXISTS (SELECT 1 FROM public.promotional_enrollments WHERE inquiry_id = NEW.id) THEN
      RAISE EXCEPTION 'test_record_has_commercial_activity: resolve the commercial relationship first';
    END IF;
  ELSIF NEW.is_test_record THEN
    IF ((NEW.status IS DISTINCT FROM OLD.status OR NEW.qualification_status IS DISTINCT FROM OLD.qualification_status)
        AND (to_jsonb(NEW) ->> 'inquiry_reopened_at') IS NOT DISTINCT FROM (to_jsonb(OLD) ->> 'inquiry_reopened_at'))
       OR (NEW.linked_workspace_id IS NOT NULL AND NEW.linked_workspace_id IS DISTINCT FROM OLD.linked_workspace_id)
       OR (NEW.linked_subscription_id IS NOT NULL
           AND NEW.linked_subscription_id IS DISTINCT FROM OLD.linked_subscription_id) THEN
      RAISE EXCEPTION 'test_record_excluded: test records cannot enter the commercial pipeline';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sales_inquiries_test_record_guard ON sales_inquiries;
CREATE TRIGGER trg_sales_inquiries_test_record_guard
  BEFORE UPDATE ON sales_inquiries
  FOR EACH ROW EXECUTE FUNCTION guard_test_record_commercial_use();

CREATE OR REPLACE FUNCTION guard_test_record_enrollment()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_test boolean;
BEGIN
  IF NEW.inquiry_id IS NOT NULL THEN
    SELECT is_test_record INTO v_test FROM public.sales_inquiries WHERE id = NEW.inquiry_id FOR SHARE;
    IF v_test IS TRUE THEN
      RAISE EXCEPTION 'test_record_excluded: test records cannot receive promotional allocations or invitations';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_promotional_enrollments_test_record_guard ON promotional_enrollments;
CREATE TRIGGER trg_promotional_enrollments_test_record_guard
  BEFORE INSERT OR UPDATE OF inquiry_id, state ON promotional_enrollments
  FOR EACH ROW EXECUTE FUNCTION guard_test_record_enrollment();

-- 4. Completion marker. Keep LAST: without it the application treats 0015 as partial and fails closed.
CREATE OR REPLACE FUNCTION inquiry_governance_0015_installed()
RETURNS integer LANGUAGE sql AS 'SELECT 1';
$pbc_m0015$;

  -- ── Postconditions (any failure undoes everything) ────────────────────
  v_after := jsonb_build_object(
    'inquiries', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s) - v_new_cols)::text AS x FROM public.sales_inquiries s) q),
    'sales_inquiry_audit', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.sales_inquiry_audit s) q),
    'platform_audit_logs', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.platform_audit_logs s) q),
    'billing_audit_logs', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.billing_audit_logs s) q),
    'prospect_privacy_requests', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.prospect_privacy_requests s) q),
    'marketing_consent_suppressions', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.marketing_consent_suppressions s) q),
    'consent_lifecycle_events', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.consent_lifecycle_events s) q),
    'billing_launch_state', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.billing_launch_state s) q),
    'promotional_campaigns', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.promotional_campaigns s) q),
    'promotional_enrollments', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.promotional_enrollments s) q),
    'notification_outbox', (SELECT md5(coalesce(string_agg(x, '|' ORDER BY x COLLATE "C"), '')) || ':' || count(*)
                    FROM (SELECT (to_jsonb(s))::text AS x FROM public.notification_outbox s) q));
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'postcondition_failed: existing rows changed';
  END IF;
  IF (SELECT count(*) FROM pg_tables WHERE schemaname = 'public') <> 57 THEN
    RAISE EXCEPTION 'postcondition_failed: unexpected table count';
  END IF;
  IF (SELECT count(*) FROM public.public_inquiry_channels) <> 4
     OR EXISTS (SELECT 1 FROM public.public_inquiry_channels WHERE is_open) THEN
    RAISE EXCEPTION 'postcondition_failed: inquiry channels are not all present and closed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_inquiries WHERE is_test_record)
     OR EXISTS (SELECT 1 FROM public.inquiry_test_classification_events)
     OR EXISTS (SELECT 1 FROM public.inquiry_test_record_submissions) THEN
    RAISE EXCEPTION 'postcondition_failed: something was classified';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid, t.tgtype::int, md5(replace(p.prosrc, chr(13), ''))) IN (
        ('trg_billing_audit_logs_immutable', to_regclass('public.billing_audit_logs'), 27, '1baaaed2677137fcbd86dab1dc8be3f1'),
        ('trg_consent_lifecycle_events_append_only', to_regclass('public.consent_lifecycle_events'), 27, 'c52b5cddf46cecbd0548019d2d1f015a'),
        ('trg_marketing_consent_suppressions_no_delete', to_regclass('public.marketing_consent_suppressions'), 11, '89d7c8778238b2aec8a0e6220c404a6f'),
        ('trg_marketing_reconsent_records_append_only', to_regclass('public.marketing_reconsent_records'), 27, 'c52b5cddf46cecbd0548019d2d1f015a'),
        ('trg_marketing_suppression_requires_reconsent', to_regclass('public.marketing_consent_suppressions'), 19, '7d47718ae1a387fb06153caec7e136b3'),
        ('trg_platform_audit_logs_immutable', to_regclass('public.platform_audit_logs'), 27, '849d8116a415fd3995bf336362022d21'),
        ('trg_sales_inquiries_email_change_protection', to_regclass('public.sales_inquiries'), 19, '44d1e6602ed286ce9e93153214ad3a21'),
        ('trg_sales_inquiries_marketing_suppression', to_regclass('public.sales_inquiries'), 23, '9d48d043b971dc51899185bc00a55f62'),
        ('trg_sales_inquiries_original_consent_evidence', to_regclass('public.sales_inquiries'), 19, '12b852aac9144b5df064e11d12479e55'),
        ('trg_sales_inquiries_pending_address_consent', to_regclass('public.sales_inquiries'), 7, '74afbeb600ee1a5c69dc76631073ee36'),
        ('trg_sales_inquiries_withdrawal_suppresses', to_regclass('public.sales_inquiries'), 21, '0181298ba83fdf30646056dc6146e3f3'),
        ('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries'), 19, '682c116d573d051eea0b993680647742'),
        ('trg_sales_inquiries_channel_open', to_regclass('public.sales_inquiries'), 7, '43140c8a1c0a19a024030bbd0be4499f'),
        ('trg_public_inquiry_channels_no_delete', to_regclass('public.public_inquiry_channels'), 11, 'abf422dbfc1c636011c530e7d6b143f6'),
        ('trg_inquiry_test_events_append_only', to_regclass('public.inquiry_test_classification_events'), 27, 'abf422dbfc1c636011c530e7d6b143f6'),
        ('trg_sales_inquiries_test_record_guard', to_regclass('public.sales_inquiries'), 19, '20e00d2a87429c5b3f6aaf60c77bbcec'),
        ('trg_promotional_enrollments_test_record_guard', to_regclass('public.promotional_enrollments'), 23, '96cafba2355483c6565ce5e6db5bfc83'))) <> 17
     OR to_regprocedure('public.inquiry_governance_0015_installed()') IS NULL THEN
    RAISE EXCEPTION 'postcondition_failed: protections are incomplete';
  END IF;
  RAISE NOTICE 'migration 0015 applied';
END
$pbc_deploy$;
