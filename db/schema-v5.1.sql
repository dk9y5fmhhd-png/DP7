-- ============================================================
-- DP7 v5.1 — HR role
--
-- HR sees only the staff activity report (calls, remarks, logins per
-- employee). No customers, deposits or settings. Safe to run repeatedly.
-- ============================================================

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'super_admin', 'hr'));

-- The HR report reads logins per day from the audit log.
CREATE INDEX IF NOT EXISTS audit_log_action_day_idx ON audit_log (action, created_at DESC);
