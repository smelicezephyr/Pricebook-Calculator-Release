-- PRODUCTION VERIFICATION for migration 0015. One read-only SELECT; safe in Replit's read-only mode.
-- BEFORE RUNNING: replace PASTE_CAMPAIGN_FINGERPRINT_FROM_PREFLIGHT with the fingerprint the preflight showed.
-- Every AUTOMATED row must show passed = true. INFORMATION ONLY rows are not checks: compare them by eye.
-- Valid right after deployment. The closed-channel and classification rows become false, correctly, once the
-- owner later opens a channel or classifies a record.
WITH baseline AS (SELECT 'PASTE_CAMPAIGN_FINGERPRINT_FROM_PREFLIGHT'::text AS campaign_fingerprint)
SELECT '01 database is neondb' AS check_name, 'AUTOMATED' AS check_type, coalesce((current_database() = 'neondb'), false) AS passed, (current_database())::text AS detail
UNION ALL SELECT '02 exactly 57 public application tables' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM pg_tables WHERE schemaname = 'public') = 57), false) AS passed, ((SELECT count(*) FROM pg_tables WHERE schemaname = 'public'))::text AS detail
UNION ALL SELECT '03 new tables, functions and indexes are in public only' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM pg_class o JOIN pg_namespace n ON n.oid = o.relnamespace WHERE o.relname = ANY (ARRAY['public_inquiry_channels','inquiry_test_classification_events','inquiry_test_record_submissions','sales_inquiries_env_test_idx','inquiry_test_classification_events_env_idx','inquiry_test_record_submissions_env_idx']) AND n.nspname = 'public') = 6
   AND NOT EXISTS (SELECT 1 FROM pg_class o JOIN pg_namespace n ON n.oid = o.relnamespace WHERE o.relname = ANY (ARRAY['public_inquiry_channels','inquiry_test_classification_events','inquiry_test_record_submissions','sales_inquiries_env_test_idx','inquiry_test_classification_events_env_idx','inquiry_test_record_submissions_env_idx']) AND n.nspname <> 'public')
   AND (SELECT count(*) FROM pg_proc o JOIN pg_namespace n ON n.oid = o.pronamespace WHERE o.proname = ANY (ARRAY['enforce_inquiry_channel_open','protect_inquiry_governance_rows','guard_test_record_commercial_use','guard_test_record_enrollment','inquiry_governance_0015_installed']) AND n.nspname = 'public') = 5
   AND NOT EXISTS (SELECT 1 FROM pg_proc o JOIN pg_namespace n ON n.oid = o.pronamespace WHERE o.proname = ANY (ARRAY['enforce_inquiry_channel_open','protect_inquiry_governance_rows','guard_test_record_commercial_use','guard_test_record_enrollment','inquiry_governance_0015_installed']) AND n.nspname <> 'public')), false) AS passed, ('')::text AS detail
UNION ALL SELECT '04 five new inquiry columns' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_inquiries' AND column_name = ANY (ARRAY['is_test_record','test_classified_at','test_classified_by_user_id','test_classified_by_name','test_classification_reason'])) = 5), false) AS passed, ('')::text AS detail
UNION ALL SELECT '05 completion marker 0014' AS check_name, 'AUTOMATED' AS check_type, coalesce((to_regprocedure('public.consent_lifecycle_0014_installed()') IS NOT NULL), false) AS passed, ('')::text AS detail
UNION ALL SELECT '06 completion marker 0015' AS check_name, 'AUTOMATED' AS check_type, coalesce((to_regprocedure('public.inquiry_governance_0015_installed()') IS NOT NULL), false) AS passed, ('')::text AS detail
UNION ALL SELECT '07 five new protections enabled and unchanged' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid, t.tgtype::int, md5(replace(p.prosrc, chr(13), ''))) IN (
        ('trg_sales_inquiries_channel_open', to_regclass('public.sales_inquiries'), 7, '43140c8a1c0a19a024030bbd0be4499f'),
        ('trg_public_inquiry_channels_no_delete', to_regclass('public.public_inquiry_channels'), 11, 'abf422dbfc1c636011c530e7d6b143f6'),
        ('trg_inquiry_test_events_append_only', to_regclass('public.inquiry_test_classification_events'), 27, 'abf422dbfc1c636011c530e7d6b143f6'),
        ('trg_sales_inquiries_test_record_guard', to_regclass('public.sales_inquiries'), 19, '20e00d2a87429c5b3f6aaf60c77bbcec'),
        ('trg_promotional_enrollments_test_record_guard', to_regclass('public.promotional_enrollments'), 23, '96cafba2355483c6565ce5e6db5bfc83'))) = 5), false) AS passed, ('')::text AS detail
UNION ALL SELECT '08 twelve earlier protections enabled and unchanged' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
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
UNION ALL SELECT '09 exactly 17 public triggers, all enabled' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) = 17 AND bool_and(t.tgenabled = 'O') FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = 'public')), false) AS passed, ('')::text AS detail
UNION ALL SELECT '10 Founding Customer global waitlist closed' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) = 1 AND bool_and(public_waitlist_open IS FALSE) FROM public.billing_launch_state)), false) AS passed, ('')::text AS detail
UNION ALL SELECT '11 Enterprise and Partner production channels closed' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) = 2 AND bool_and(is_open IS FALSE) FROM public.public_inquiry_channels WHERE environment = 'production')), false) AS passed, (SELECT string_agg(environment || ':' || channel || '=' || is_open, ', ' ORDER BY environment, channel) FROM public.public_inquiry_channels)::text AS detail
UNION ALL SELECT '12 all five commercial launch flags false' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT count(*) = 1 AND bool_and(public_registration_open IS FALSE AND public_waitlist_open IS FALSE AND customer_checkout_enabled IS FALSE AND live_billing_enabled IS FALSE AND production_enforcement_enabled IS FALSE) FROM public.billing_launch_state)), false) AS passed, ((SELECT string_agg('public_registration_open=' || public_registration_open || ', ' || 'public_waitlist_open=' || public_waitlist_open || ', ' || 'customer_checkout_enabled=' || customer_checkout_enabled || ', ' || 'live_billing_enabled=' || live_billing_enabled || ', ' || 'production_enforcement_enabled=' || production_enforcement_enabled, '; ') FROM public.billing_launch_state))::text AS detail
UNION ALL SELECT '13 campaign configuration matches the preflight baseline' AS check_name, 'AUTOMATED' AS check_type, coalesce(((SELECT campaign_fingerprint FROM baseline) = md5(
    coalesce((SELECT string_agg((to_jsonb(c) - ARRAY['created_at','updated_at'])::text, '|' ORDER BY c.id)
                FROM public.promotional_campaigns c), '') || '#' ||
    coalesce((SELECT string_agg(((to_jsonb(v) - ARRAY['created_at','enrollment_deadline','approved_at'])
                || jsonb_build_object('deadline', extract(epoch FROM v.enrollment_deadline),
                                      'approved', extract(epoch FROM v.approved_at)))::text, '|' ORDER BY v.id)
                FROM public.promotional_campaign_versions v), ''))), false) AS passed, (md5(
    coalesce((SELECT string_agg((to_jsonb(c) - ARRAY['created_at','updated_at'])::text, '|' ORDER BY c.id)
                FROM public.promotional_campaigns c), '') || '#' ||
    coalesce((SELECT string_agg(((to_jsonb(v) - ARRAY['created_at','enrollment_deadline','approved_at'])
                || jsonb_build_object('deadline', extract(epoch FROM v.enrollment_deadline),
                                      'approved', extract(epoch FROM v.approved_at)))::text, '|' ORDER BY v.id)
                FROM public.promotional_campaign_versions v), '')))::text AS detail
UNION ALL SELECT '14 no record is classified as test' AS check_name, 'AUTOMATED' AS check_type, coalesce((NOT EXISTS (SELECT 1 FROM public.sales_inquiries WHERE is_test_record) AND NOT EXISTS (SELECT 1 FROM public.inquiry_test_classification_events) AND NOT EXISTS (SELECT 1 FROM public.inquiry_test_record_submissions)), false) AS passed, ('')::text AS detail
UNION ALL SELECT '15 inquiry count (compare with preflight; new ones may arrive)' AS check_name, 'INFORMATION ONLY' AS check_type, NULL::boolean AS passed, (SELECT count(*) FROM public.sales_inquiries)::text AS detail
ORDER BY check_name;
