-- Phase 6G.12F.6A.2 — Independent public inquiry channels and test record classification. Requires 0014.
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
