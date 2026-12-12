-- Phase 6C: Durable Transactional Notification Outbox, Resend Delivery Events, Preferences,
-- Suppression List, Founding Reinstatement Audit & Promotional Interval Transition Previews
-- Strictly additive and idempotent.

CREATE TABLE IF NOT EXISTS notification_outbox (
  id serial PRIMARY KEY,
  business_event_key text NOT NULL UNIQUE,
  notification_type text NOT NULL,
  recipient_email_masked text NOT NULL,
  recipient_hash text NOT NULL,
  template_version text NOT NULL DEFAULT '2026-12-v1',
  environment text NOT NULL DEFAULT 'development',
  delivery_mode text NOT NULL DEFAULT 'suppressed',
  state text NOT NULL DEFAULT 'suppressed',
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  next_attempt_at timestamp with time zone,
  provider_message_id text,
  last_error_class text,
  correlation_id text,
  allow_auto_replay boolean NOT NULL DEFAULT false,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS notification_outbox_state_idx
  ON notification_outbox (state, next_attempt_at);

CREATE INDEX IF NOT EXISTS notification_outbox_provider_msg_idx
  ON notification_outbox (provider_message_id);

CREATE TABLE IF NOT EXISTS notification_delivery_events (
  id serial PRIMARY KEY,
  provider_event_id text NOT NULL UNIQUE,
  outbox_id integer REFERENCES notification_outbox(id) ON DELETE SET NULL,
  provider_message_id text,
  event_type text NOT NULL,
  environment text NOT NULL DEFAULT 'development',
  payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  id serial PRIMARY KEY,
  workspace_id integer REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id, category)
);

CREATE TABLE IF NOT EXISTS notification_suppression_list (
  id serial PRIMARY KEY,
  recipient_hash text NOT NULL UNIQUE,
  reason text NOT NULL,
  provider_message_id text,
  resolved_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS promotional_reinstatement_audit (
  id serial PRIMARY KEY,
  enrollment_id integer NOT NULL REFERENCES promotional_enrollments(id) ON DELETE CASCADE,
  campaign_id integer NOT NULL REFERENCES promotional_campaigns(id) ON DELETE CASCADE,
  campaign_version_id integer NOT NULL REFERENCES promotional_campaign_versions(id) ON DELETE RESTRICT,
  actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  actor_name text NOT NULL,
  reason text NOT NULL,
  original_promo_starts_at timestamp with time zone NOT NULL,
  original_promo_expires_at timestamp with time zone NOT NULL,
  provider_redemption_conflict boolean NOT NULL DEFAULT true,
  execution_status text NOT NULL DEFAULT 'approved_pending_provider_mechanism',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS promotional_transition_previews (
  id serial PRIMARY KEY,
  enrollment_id integer REFERENCES promotional_enrollments(id) ON DELETE SET NULL,
  plan_id text NOT NULL,
  current_interval text NOT NULL,
  requested_interval text NOT NULL,
  additional_tenants integer NOT NULL DEFAULT 0,
  allocation_method text NOT NULL DEFAULT 'exact_calendar_day_ratio',
  preview_payload jsonb NOT NULL,
  provider_execution_blocked boolean NOT NULL DEFAULT true,
  created_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
