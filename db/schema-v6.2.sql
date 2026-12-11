-- Performance Report: every role that already has My Calls gets it, once.
-- After that the Roles screen decides.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'caller_report_granted') THEN
    UPDATE roles SET permissions = array_append(permissions, 'caller_report')
     WHERE 'mycalls' = ANY(permissions) AND NOT ('caller_report' = ANY(permissions));
    INSERT INTO settings (key, value) VALUES ('caller_report_granted', 'true'::jsonb);
  END IF;
END $$;
