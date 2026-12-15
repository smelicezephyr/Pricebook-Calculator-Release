-- Phase 6G.3B: Secure Public Waitlist and Pre-Launch Customer Acquisition
-- Forward-only, idempotent migration.
-- Preserves all existing records, defaults all commercial controls closed,
-- adds environment isolation, consent metadata, concurrency-safe deduplication,
-- and durable multi-instance rate limiting.

-- 1. Independent server-enforced public waitlist launch control (default closed)
ALTER TABLE billing_launch_state
  ADD COLUMN IF NOT EXISTS public_waitlist_open boolean NOT NULL DEFAULT false;

-- 2. Environment isolation, privacy/consent metadata, and duplicate tracking on sales_inquiries
-- Existing-data note: persistent heliumdb currently contains 0 rows in sales_inquiries.
-- For any pre-existing records in another environment, the safe default 'development' is applied
-- rather than guessing 'production'; ambiguous historical rows must be reviewed before promotion.
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'development';
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS marketing_consent boolean NOT NULL DEFAULT false;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS consent_recorded_at timestamp with time zone;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS disclosure_version text;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS duplicate_submission_count integer NOT NULL DEFAULT 0;
ALTER TABLE sales_inquiries
  ADD COLUMN IF NOT EXISTS last_duplicate_at timestamp with time zone;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sales_inquiries_environment_check'
  ) THEN
    ALTER TABLE sales_inquiries
      ADD CONSTRAINT sales_inquiries_environment_check
      CHECK (environment IN ('development', 'production'));
  END IF;
END $$;

-- Environment-scoped query and concurrency-safe deduplication indexes
CREATE INDEX IF NOT EXISTS sales_inquiries_env_type_status_idx
  ON sales_inquiries (environment, inquiry_type, status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS sales_inquiries_env_dedup_uidx
  ON sales_inquiries (environment, dedup_hash);

-- 3. Retain environment context on inquiry audit records
ALTER TABLE sales_inquiry_audit
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'development';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sales_inquiry_audit_environment_check'
  ) THEN
    ALTER TABLE sales_inquiry_audit
      ADD CONSTRAINT sales_inquiry_audit_environment_check
      CHECK (environment IN ('development', 'production'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS sales_inquiry_audit_env_created_idx
  ON sales_inquiry_audit (environment, created_at DESC);

-- 4. Durable, multi-instance, privacy-conscious public inquiry rate limiting
CREATE TABLE IF NOT EXISTS public_inquiry_rate_limits (
  scope_key text NOT NULL,
  environment text NOT NULL,
  window_start timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  hit_count integer NOT NULL DEFAULT 1,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, environment, window_start),
  CONSTRAINT public_inquiry_rate_limits_env_check CHECK (environment IN ('development', 'production'))
);

CREATE INDEX IF NOT EXISTS public_inquiry_rate_limits_expires_idx
  ON public_inquiry_rate_limits (expires_at);
