-- HR can add, update and remove a caller's TeleCMI ID (and nothing else about a user).
-- Given to the built-in HR role once; after that the Roles screen decides.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'hr_telecmi_granted') THEN
    UPDATE roles SET permissions = array_append(permissions, 'hr_telecmi')
     WHERE key = 'hr' AND NOT ('hr_telecmi' = ANY(permissions));
    INSERT INTO settings (key, value) VALUES ('hr_telecmi_granted', 'true'::jsonb);
  END IF;
END $$;
