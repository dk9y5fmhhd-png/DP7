-- Caller → language caller transfer.
--
-- A caller who reaches a customer that speaks another language (Tamil, Telugu,
-- Kannada…) can send them to the language caller (Ziyad). The customer leaves
-- the sender's data at once and shows in the new caller's calling list from the
-- NEXT day. Every transfer is kept in customer_transfers for the Admin.
--
-- Safe to run repeatedly.

-- First day the customer may show in the new caller's list. The calling lists
-- and the cadence recalculation both honour it, so an upload or a refresh
-- cannot bring the customer back to today.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS transfer_on DATE;

CREATE TABLE IF NOT EXISTS customer_transfers (
  id            BIGSERIAL PRIMARY KEY,
  customer_id   INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  username      TEXT NOT NULL,
  from_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  to_user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  from_name     TEXT NOT NULL DEFAULT '',   -- names kept as written, in case a user is removed later
  to_name       TEXT NOT NULL DEFAULT '',
  language      TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  transferred_on DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_on  DATE NOT NULL,              -- the day it shows in the new caller's list
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS customer_transfers_day_idx  ON customer_transfers (transferred_on DESC, id DESC);
CREATE INDEX IF NOT EXISTS customer_transfers_from_idx ON customer_transfers (from_user_id, transferred_on DESC);
CREATE INDEX IF NOT EXISTS customer_transfers_to_idx   ON customer_transfers (to_user_id, transferred_on DESC);
CREATE INDEX IF NOT EXISTS customer_transfers_user_idx ON customer_transfers (LOWER(username));

-- Once: every role that already has My Calls may transfer, and the language
-- caller is the user named Ziyad (only if exactly one user has that name).
-- After that the Roles screen and the Transfers page decide.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'transfer_granted') THEN
    UPDATE roles SET permissions = array_append(permissions, 'customers.transfer')
     WHERE 'mycalls' = ANY(permissions) AND NOT ('customers.transfer' = ANY(permissions));
    INSERT INTO settings (key, value) VALUES ('transfer_granted', 'true'::jsonb);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'transfer_target_id')
     AND (SELECT COUNT(*) FROM users WHERE name ILIKE 'ziyad%') = 1 THEN
    INSERT INTO settings (key, value)
      SELECT 'transfer_target_id', to_jsonb(id) FROM users WHERE name ILIKE 'ziyad%';
  END IF;
END $$;
