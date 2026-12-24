-- PRODUCTION PREFLIGHT for migration 0015. One read-only SELECT, run BEFORE the deployment script.
-- Keep the whole result. It changes nothing and reads no personal data, only counts and configuration.
-- "captured at" is the time to note for point-in-time recovery.
SELECT '01 database is neondb' AS check_name, 'AUTOMATED' AS check_type, coalesce((current_database() = 'neondb'), false) AS passed, (current_database())::text AS detail
UNION ALL SELECT '02 captured at (UTC), recovery timestamp' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || ' UTC')::text AS detail
UNION ALL SELECT '03 exactly 54 public application tables' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM pg_tables WHERE schemaname = 'public') = 54), false) AS passed, ((SELECT count(*) FROM pg_tables WHERE schemaname = 'public'))::text AS detail
UNION ALL SELECT '04 completion marker 0014' AS check_name, 'AUTOMATED' AS check_type, coalesce((to_regprocedure('public.consent_lifecycle_0014_installed()') IS NOT NULL), false) AS passed, ('')::text AS detail
UNION ALL SELECT '05 migration 0015 not yet present' AS check_name, 'AUTOMATED' AS check_type, coalesce((to_regclass('public.public_inquiry_channels') IS NULL AND to_regprocedure('public.inquiry_governance_0015_installed()') IS NULL), false) AS passed, ('')::text AS detail
UNION ALL SELECT '06 twelve earlier protections enabled and unchanged' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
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
        ('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries'), 19, '682c116d573d051eea0b993680647742'))) = 12), false) AS passed, ('')::text AS detail
UNION ALL SELECT '07 Founding waitlist and all five commercial flags closed' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) = 1 AND bool_and(public_registration_open IS FALSE AND public_waitlist_open IS FALSE AND customer_checkout_enabled IS FALSE AND live_billing_enabled IS FALSE AND production_enforcement_enabled IS FALSE) FROM public.billing_launch_state)), false) AS passed, ((SELECT string_agg('public_registration_open=' || public_registration_open || ', ' || 'public_waitlist_open=' || public_waitlist_open || ', ' || 'customer_checkout_enabled=' || customer_checkout_enabled || ', ' || 'live_billing_enabled=' || live_billing_enabled || ', ' || 'production_enforcement_enabled=' || production_enforcement_enabled, '; ') FROM public.billing_launch_state))::text AS detail
UNION ALL SELECT '08 campaign fingerprint (paste into the verification script)' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT md5(
    coalesce((SELECT string_agg((to_jsonb(c) - ARRAY['created_at','updated_at'])::text, '|' ORDER BY c.id)
                FROM public.promotional_campaigns c), '') || '#' ||
    coalesce((SELECT string_agg(((to_jsonb(v) - ARRAY['created_at','enrollment_deadline','approved_at'])
                || jsonb_build_object('deadline', extract(epoch FROM v.enrollment_deadline),
                                      'approved', extract(epoch FROM v.approved_at)))::text, '|' ORDER BY v.id)
                FROM public.promotional_campaign_versions v), '')))::text AS detail
UNION ALL SELECT '09 campaign configuration' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT string_agg(campaign_key || ': state=' || lifecycle_state || ', waitlist=' || waitlist_enabled || ', enrollment=' || enrollment_enabled || ', redemption=' || redemption_enabled || ', max=' || max_qualifying_orgs, '; ' ORDER BY id) FROM public.promotional_campaigns)::text AS detail
UNION ALL SELECT '10 inquiries by environment and type' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT coalesce(string_agg(environment || '/' || inquiry_type || '=' || n, ', ' ORDER BY environment, inquiry_type), 'none') FROM (SELECT environment, inquiry_type, count(*) AS n FROM public.sales_inquiries GROUP BY 1, 2) q)::text AS detail
UNION ALL SELECT '11 consent: operational, marketing, marketing withdrawn, inquiry withdrawn' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT count(*) FILTER (WHERE contact_consent) || ', ' || count(*) FILTER (WHERE marketing_consent) || ', ' || count(*) FILTER (WHERE marketing_consent_withdrawn_at IS NOT NULL) || ', ' || count(*) FILTER (WHERE inquiry_withdrawn_at IS NOT NULL) FROM public.sales_inquiries)::text AS detail
UNION ALL SELECT '12 marketing suppressions' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT count(*) FROM public.marketing_consent_suppressions)::text AS detail
UNION ALL SELECT '13 privacy requests' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT count(*) FROM public.prospect_privacy_requests)::text AS detail
UNION ALL SELECT '14 audit rows: inquiry, platform, billing, promotion' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT (SELECT count(*) FROM public.sales_inquiry_audit) || ', ' || (SELECT count(*) FROM public.platform_audit_logs) || ', ' || (SELECT count(*) FROM public.billing_audit_logs) || ', ' || (SELECT count(*) FROM public.promotional_audit_log))::text AS detail
UNION ALL SELECT '15 promotional enrollments and queued email' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT (SELECT count(*) FROM public.promotional_enrollments) || ', ' || (SELECT count(*) FROM public.notification_outbox WHERE state IN ('reserved','pending','sending','deferred','reconciliation_required')))::text AS detail
ORDER BY check_name;
