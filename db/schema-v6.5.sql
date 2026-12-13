-- Office Users (VIP): new customers move there only after 100 successful
-- deposits (was 26). Premium VIP and High Value move up with it, to 150 and 200,
-- so both stay above the Office threshold.
--
-- Customers already in Office Users are NOT touched: a VIP customer is never
-- demoted, so everyone there stays exactly as they are, with the same caller
-- and tier. Only customers who reach the new numbers from now on move.
--
-- The stored numbers change once, and only while they are still the old
-- defaults (26 / 51 / 101). A value set on the Settings screen is never
-- overwritten, because the marker below stays.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'vip_min_100_done') THEN
    UPDATE settings SET value = '100'::jsonb WHERE key = 'vip_min_count' AND value = '26'::jsonb;
    UPDATE settings SET value = '150'::jsonb WHERE key = 'vip_premium_count' AND value = '51'::jsonb;
    UPDATE settings SET value = '200'::jsonb WHERE key = 'vip_high_count' AND value = '101'::jsonb;
    INSERT INTO settings (key, value) VALUES ('vip_min_100_done', 'true'::jsonb);
  END IF;
END $$;
