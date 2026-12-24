-- PRODUCTION VERIFICATION for migration 0015. One read-only SELECT; safe in Replit's read-only mode.
-- Every row should show passed = true. Rows 7 and 8 describe the state right after deployment: they
-- become false, correctly, once the owner opens a channel or classifies a record.
SELECT '1 database is neondb' AS check_name, (current_database() = 'neondb') AS passed, current_database()::text AS detail
UNION ALL SELECT '2 new tables exist' AS check_name, ((SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY (ARRAY['public_inquiry_channels','inquiry_test_classification_events','inquiry_test_record_submissions'])) = 3) AS passed, ''::text AS detail
UNION ALL SELECT '3 new inquiry columns' AS check_name, ((SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_inquiries' AND column_name = ANY (ARRAY['is_test_record','test_classified_at','test_classified_by_user_id','test_classified_by_name','test_classification_reason'])) = 5) AS passed, ''::text AS detail
UNION ALL SELECT '4 new protections enabled and unchanged' AS check_name, ((SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid, t.tgtype::int, md5(replace(p.prosrc, chr(13), ''))) IN (
        ('trg_sales_inquiries_channel_open', to_regclass('public.sales_inquiries'), 7, '43140c8a1c0a19a024030bbd0be4499f'),
        ('trg_public_inquiry_channels_no_delete', to_regclass('public.public_inquiry_channels'), 11, 'abf422dbfc1c636011c530e7d6b143f6'),
        ('trg_inquiry_test_events_append_only', to_regclass('public.inquiry_test_classification_events'), 27, 'abf422dbfc1c636011c530e7d6b143f6'),
        ('trg_sales_inquiries_test_record_guard', to_regclass('public.sales_inquiries'), 19, '20e00d2a87429c5b3f6aaf60c77bbcec'),
        ('trg_promotional_enrollments_test_record_guard', to_regclass('public.promotional_enrollments'), 23, '96cafba2355483c6565ce5e6db5bfc83'))) = 5) AS passed, ''::text AS detail
UNION ALL SELECT '5 earlier protections enabled and unchanged' AS check_name, ((SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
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
        ('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries'), 19, '682c116d573d051eea0b993680647742'))) = 12) AS passed, ''::text AS detail
UNION ALL SELECT '6 completion marker' AS check_name, (to_regprocedure('public.inquiry_governance_0015_installed()') IS NOT NULL) AS passed, ''::text AS detail
UNION ALL SELECT '7 four channels present and closed' AS check_name, ((SELECT count(*) FROM public.public_inquiry_channels) = 4 AND NOT EXISTS (SELECT 1 FROM public.public_inquiry_channels WHERE is_open)) AS passed, (SELECT string_agg(environment || ':' || channel || '=' || is_open, ', ' ORDER BY environment, channel) FROM public.public_inquiry_channels)::text AS detail
UNION ALL SELECT '8 nothing classified as test' AS check_name, (NOT EXISTS (SELECT 1 FROM public.sales_inquiries WHERE is_test_record) AND NOT EXISTS (SELECT 1 FROM public.inquiry_test_classification_events)) AS passed, ''::text AS detail
UNION ALL SELECT '9 inquiry count (compare with before)' AS check_name, (true) AS passed, (SELECT count(*) FROM public.sales_inquiries)::text AS detail
ORDER BY check_name;
