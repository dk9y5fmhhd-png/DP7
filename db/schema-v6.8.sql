-- v6.8: move a customer from Office Users to another user (Office Users page).
-- Once: every role that may already assign on a VIP tier page may do it here too.
-- After that the Roles screen decides.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'office_assign_granted') THEN
    UPDATE roles SET permissions = array_append(permissions, 'office.assign')
     WHERE permissions && ARRAY['vip_customers.assign', 'premium_vip.assign', 'high_value.assign']
       AND NOT ('office.assign' = ANY(permissions));
    INSERT INTO settings (key, value) VALUES ('office_assign_granted', 'true'::jsonb);
  END IF;
END $$;
