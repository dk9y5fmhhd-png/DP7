-- Office Users (VIP): MORE than 25 successful deposits, so VIP starts at 26.
-- Moves the stored threshold from the old default (25) once. A value an admin
-- sets later is never touched again, because the marker below stays.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'vip_min_26_done') THEN
    UPDATE settings SET value = '26'::jsonb
     WHERE key = 'vip_min_count' AND value = '25'::jsonb;
    INSERT INTO settings (key, value) VALUES ('vip_min_26_done', 'true'::jsonb);
  END IF;
END $$;
