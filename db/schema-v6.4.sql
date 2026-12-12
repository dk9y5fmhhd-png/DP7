-- Withdrawals, and the deposit / withdrawal / net figures built on them.
--
--   withdrawals          one row per withdrawal; the UTR is unique, so the same
--                        withdrawal can never be counted twice
--   withdrawal_staging   an uploaded file waiting for "Save" (the preview step)
--   settings.finance_start   the go-live date: deposits and withdrawals are both
--                        counted from it, so the net balance compares like with like
--
-- The Finance page is given once to every role that already has My Calls, and
-- to the HR role (which sees regular customers only). After that the Roles
-- screen decides. Everything here is additive and safe to run again.

CREATE TABLE IF NOT EXISTS withdrawals (
  id          BIGSERIAL PRIMARY KEY,
  play_date   DATE NOT NULL,
  username    TEXT NOT NULL,
  amount      NUMERIC(14,2) NOT NULL DEFAULT 0,
  utr         TEXT,
  status      TEXT NOT NULL DEFAULT 'successful',
  source      TEXT NOT NULL DEFAULT 'upload',
  batch       TEXT,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_utr_uniq ON withdrawals (LOWER(utr)) WHERE utr IS NOT NULL AND utr <> '';
CREATE INDEX IF NOT EXISTS withdrawals_user_date_idx ON withdrawals (LOWER(username), play_date);
CREATE INDEX IF NOT EXISTS withdrawals_date_idx ON withdrawals (play_date);
CREATE INDEX IF NOT EXISTS withdrawals_batch_idx ON withdrawals (batch) WHERE batch IS NOT NULL;
CREATE INDEX IF NOT EXISTS deposits_user_date_idx ON deposits (LOWER(username), play_date);

CREATE TABLE IF NOT EXISTS withdrawal_staging (
  batch       TEXT PRIMARY KEY,
  filename    TEXT NOT NULL DEFAULT '',
  rows        JSONB NOT NULL,
  summary     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'finance_granted') THEN
    UPDATE roles SET permissions = array_append(permissions, 'finance')
     WHERE ('mycalls' = ANY(permissions) OR key = 'hr') AND NOT ('finance' = ANY(permissions));
    INSERT INTO settings (key, value) VALUES ('finance_granted', 'true'::jsonb);
  END IF;
END $$;
