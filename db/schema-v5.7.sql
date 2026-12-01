-- ============================================================
-- DP7 v5.7 — permissions per module, page and action
--
-- Until now most pages implied their buttons. Each button is now its own
-- permission (src/lib/rbac.js). So that nobody loses anything on the day this
-- runs, every role gets the actions it could already do. This happens ONCE
-- (marker in settings): actions unticked later stay unticked.
-- ============================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM settings WHERE key = 'rbac_actions_v57') THEN
    RETURN;
  END IF;

  WITH map(had, gets) AS (VALUES
    ('customers.manage', ARRAY['customers.assign','customers.flag','customers.sync','customers.delete','customers.delete_all']),
    ('data.clear',       ARRAY['upload.clear']),
    ('vip.assign',       ARRAY['vip_customers.assign','premium_vip.assign','high_value.assign']),
    ('upload',           ARRAY['upload.customers','upload.deposits']),
    ('adddata',          ARRAY['adddata.save','adddata.delete_day']),
    ('mycalls',          ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('priority',         ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('customers',        ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('due',              ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('vip_customers',    ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('premium_vip',      ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('high_value',       ARRAY['calls.dial','remarks.add','remarks.fake_delete']),
    ('whatsapp',         ARRAY['whatsapp.send']),
    ('whatsapp.templates', ARRAY['whatsapp.templates.save','whatsapp.templates.delete']),
    ('whatsapp.optouts',   ARRAY['whatsapp.optouts.add','whatsapp.optouts.remove']),
    ('wa_numbers',       ARRAY['wa_numbers.add','wa_numbers.edit','wa_numbers.link','wa_numbers.delete']),
    ('approvals',        ARRAY['approvals.decide']),
    ('followups',        ARRAY['remarks.add','followups.delete']),
    ('assign',           ARRAY['assign.manual','assign.import']),
    ('cadence',          ARRAY['cadence.refresh']),
    ('callers',          ARRAY['callers.split','callers.team'])
  )
  UPDATE roles r SET permissions = ARRAY(
    SELECT DISTINCT p FROM (
      SELECT unnest(r.permissions) AS p
      UNION ALL
      SELECT unnest(m.gets) FROM map m WHERE m.had = ANY(r.permissions)
    ) x
    WHERE p NOT IN ('customers.manage', 'data.clear', 'vip.assign')
    ORDER BY p)
  WHERE NOT r.locked;

  UPDATE roles SET description = 'Callers.' WHERE key = 'admin' AND description LIKE 'Callers. Pages are ticked%';
  INSERT INTO settings (key, value) VALUES ('rbac_actions_v57', 'true'::jsonb);
END $$;
