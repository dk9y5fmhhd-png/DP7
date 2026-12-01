-- ============================================================
-- DP7 v5.8 — dashboard sections are permissions of their own
--
-- Until now "Dashboard" showed every box on it. Roles that had it keep every
-- box. Runs ONCE (marker in settings): boxes unticked later stay unticked.
-- ============================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM settings WHERE key = 'rbac_dashboard_v58') THEN
    RETURN;
  END IF;
  UPDATE roles SET permissions = ARRAY(
    SELECT DISTINCT p FROM unnest(permissions || ARRAY['dashboard.queue','dashboard.vip','dashboard.totals',
      'dashboard.cohorts','dashboard.trend','dashboard.followup_types','dashboard.top_clients','dashboard.followups']) p
    ORDER BY p)
  WHERE NOT locked AND 'dashboard' = ANY(permissions);
  INSERT INTO settings (key, value) VALUES ('rbac_dashboard_v58', 'true'::jsonb);
END $$;
