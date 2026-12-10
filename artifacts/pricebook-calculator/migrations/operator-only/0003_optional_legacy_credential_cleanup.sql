-- OPTIONAL OPERATOR-AUTHORIZED REMEDIATION MIGRATION (DO NOT RUN WITHOUT EXPLICIT OWNER APPROVAL)
--
-- Purpose:
--   Clears unused legacy default values from settings.servicetitan_password and settings.admin_pin.
--   Neither column is consumed by any active authentication, authorization, integration, or UI workflow,
--   and API responses now strip both fields unconditionally (sanitizeSettingsResponse).
--
-- Pre-execution verification (read-only):
--   SELECT COUNT(*) FILTER (WHERE servicetitan_password <> '') AS non_empty_pw,
--          COUNT(*) FILTER (WHERE admin_pin <> '') AS non_empty_pin
--   FROM settings;
--
-- Rollback considerations:
--   Take a PostgreSQL backup/snapshot before executing. Clearing unused legacy columns is
--   non-reversible without a backup, though no active code path reads these columns.

BEGIN;

UPDATE settings
SET servicetitan_password = ''
WHERE servicetitan_password IS NOT NULL AND servicetitan_password <> '';

UPDATE settings
SET admin_pin = ''
WHERE admin_pin IS NOT NULL AND admin_pin <> '';

COMMIT;
