-- READ-ONLY verification after production_0013_0014_deploy.sql. One SELECT; changes nothing.
-- Before any new inquiry is accepted, the sales_inquiries and sales_inquiry_audit row counts should be 0.
-- PASS = expected matches. FAIL = stop and do not publish. INFO = row counts to compare with the preflight.
SELECT check_name, expected, actual,
       CASE WHEN expected IS NULL THEN 'INFO' WHEN actual = expected THEN 'PASS' ELSE 'FAIL' END AS result
FROM (
  SELECT 1 AS ord, '0012 audit triggers enabled' AS check_name, 2::bigint AS expected, (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid) IN (('trg_platform_audit_logs_immutable', to_regclass('public.platform_audit_logs')),('trg_billing_audit_logs_immutable', to_regclass('public.billing_audit_logs'))))::bigint AS actual
  UNION ALL
  SELECT 2 AS ord, '0013 privacy triggers enabled' AS check_name, 2::bigint AS expected, (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid) IN (('trg_sales_inquiries_marketing_suppression', to_regclass('public.sales_inquiries')),('trg_marketing_consent_suppressions_no_delete', to_regclass('public.marketing_consent_suppressions'))))::bigint AS actual
  UNION ALL
  SELECT 3 AS ord, '0014 lifecycle triggers enabled' AS check_name, 8::bigint AS expected, (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (t.tgname::text, t.tgrelid) IN (('trg_consent_lifecycle_events_append_only', to_regclass('public.consent_lifecycle_events')),('trg_marketing_reconsent_records_append_only', to_regclass('public.marketing_reconsent_records')),('trg_marketing_suppression_requires_reconsent', to_regclass('public.marketing_consent_suppressions')),('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries')),('trg_sales_inquiries_withdrawal_suppresses', to_regclass('public.sales_inquiries')),('trg_sales_inquiries_email_change_protection', to_regclass('public.sales_inquiries')),('trg_sales_inquiries_pending_address_consent', to_regclass('public.sales_inquiries')),('trg_sales_inquiries_original_consent_evidence', to_regclass('public.sales_inquiries'))))::bigint AS actual
  UNION ALL
  SELECT 4 AS ord, 'completion marker present' AS check_name, 1::bigint AS expected, (CASE WHEN to_regprocedure('public.consent_lifecycle_0014_installed()') IS NULL THEN 0 ELSE 1 END)::bigint AS actual
  UNION ALL
  SELECT 5 AS ord, 'new inquiry columns' AS check_name, 14::bigint AS expected, (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_inquiries' AND column_name = ANY (ARRAY['original_marketing_consent','marketing_consent_withdrawn_at','marketing_consent_withdrawn_by_user_id','marketing_consent_withdrawn_by_name','marketing_consent_withdrawal_reason','inquiry_withdrawn_at','inquiry_withdrawal_effective_at','inquiry_withdrawn_by_user_id','inquiry_withdrawn_by_name','inquiry_withdrawal_verification_method','inquiry_withdrawal_reason','inquiry_reopened_at','marketing_reconsented_at','email_corrected_at']))::bigint AS actual
  UNION ALL
  SELECT 6 AS ord, 'new tables' AS check_name, 6::bigint AS expected, (SELECT count(*) FROM unnest(ARRAY['marketing_consent_suppressions','prospect_privacy_requests','consent_lifecycle_events','marketing_reconsent_records','marketing_export_reconciliations','marketing_recovery_holds']) n WHERE to_regclass('public.' || n) IS NOT NULL)::bigint AS actual
  UNION ALL
  SELECT 7 AS ord, 'public tables' AS check_name, 54::bigint AS expected, (SELECT count(*) FROM pg_tables WHERE schemaname = 'public')::bigint AS actual
  UNION ALL
  SELECT 8 AS ord, 'connected database is neondb' AS check_name, 1::bigint AS expected, ((current_database() = 'neondb')::int)::bigint AS actual
  UNION ALL
  SELECT 9 AS ord, 'new functions in public' AS check_name, 11::bigint AS expected, ((SELECT count(*) FROM pg_proc WHERE pronamespace = to_regnamespace('public') AND proname = ANY (ARRAY['enforce_marketing_consent_suppression','protect_marketing_consent_suppressions','protect_consent_evidence','require_reconsent_evidence','guard_withdrawn_inquiry_pipeline','suppress_marketing_email','suppress_marketing_on_inquiry_withdrawal','protect_marketing_on_email_change','withhold_consent_for_unconfirmed_corrected_address','preserve_original_consent_evidence','consent_lifecycle_0014_installed'])))::bigint AS actual
  UNION ALL
  SELECT 10 AS ord, 'new tables or functions outside public' AS check_name, 0::bigint AS expected, ((SELECT count(*) FROM pg_class c WHERE c.relnamespace IS DISTINCT FROM to_regnamespace('public') AND c.relname = ANY (ARRAY['marketing_consent_suppressions','prospect_privacy_requests','consent_lifecycle_events','marketing_reconsent_records','marketing_export_reconciliations','marketing_recovery_holds'])) + (SELECT count(*) FROM pg_proc p WHERE p.pronamespace IS DISTINCT FROM to_regnamespace('public') AND p.proname = ANY (ARRAY['enforce_marketing_consent_suppression','protect_marketing_consent_suppressions','protect_consent_evidence','require_reconsent_evidence','guard_withdrawn_inquiry_pipeline','suppress_marketing_email','suppress_marketing_on_inquiry_withdrawal','protect_marketing_on_email_change','withhold_consent_for_unconfirmed_corrected_address','preserve_original_consent_evidence','consent_lifecycle_0014_installed'])))::bigint AS actual
  UNION ALL
  SELECT 100, 'rows: sales_inquiries', NULL::bigint,
    CASE WHEN to_regclass('public.sales_inquiries') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.sales_inquiries', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 101, 'rows: sales_inquiry_audit', NULL::bigint,
    CASE WHEN to_regclass('public.sales_inquiry_audit') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.sales_inquiry_audit', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 102, 'rows: platform_audit_logs', NULL::bigint,
    CASE WHEN to_regclass('public.platform_audit_logs') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.platform_audit_logs', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 103, 'rows: billing_audit_logs', NULL::bigint,
    CASE WHEN to_regclass('public.billing_audit_logs') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.billing_audit_logs', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 104, 'rows: marketing_consent_suppressions', NULL::bigint,
    CASE WHEN to_regclass('public.marketing_consent_suppressions') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.marketing_consent_suppressions', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 105, 'rows: prospect_privacy_requests', NULL::bigint,
    CASE WHEN to_regclass('public.prospect_privacy_requests') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.prospect_privacy_requests', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 106, 'rows: consent_lifecycle_events', NULL::bigint,
    CASE WHEN to_regclass('public.consent_lifecycle_events') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.consent_lifecycle_events', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 107, 'rows: marketing_reconsent_records', NULL::bigint,
    CASE WHEN to_regclass('public.marketing_reconsent_records') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.marketing_reconsent_records', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 108, 'rows: marketing_export_reconciliations', NULL::bigint,
    CASE WHEN to_regclass('public.marketing_export_reconciliations') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.marketing_export_reconciliations', false, true, '')))[1]::text::bigint END
  UNION ALL
  SELECT 109, 'rows: marketing_recovery_holds', NULL::bigint,
    CASE WHEN to_regclass('public.marketing_recovery_holds') IS NOT NULL THEN
      (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.marketing_recovery_holds', false, true, '')))[1]::text::bigint END
) checks
ORDER BY ord;
