-- ============================================================
-- DP7 v5.6 — more than one role per person
--
-- users.role stays the MAIN role (who the person is, and whether they can be
-- given customers). user_roles adds EXTRA roles on top, each optionally until
-- a date — e.g. a temporary role given to one person for a week. A person's
-- permissions = main role + every extra role not yet expired.
-- New table only; safe to run repeatedly.
-- ============================================================

CREATE TABLE IF NOT EXISTS user_roles (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL REFERENCES roles(key) ON DELETE CASCADE ON UPDATE CASCADE,
  until      DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (user_id, role)
);
CREATE INDEX IF NOT EXISTS user_roles_role_idx ON user_roles (role);

-- Same rule as the app: main role + extra roles still in date + (old) ticked pages.
CREATE OR REPLACE FUNCTION user_has_perm(p_user INTEGER, p_perm TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
      FROM users u
      JOIN roles r ON r.key = u.role
     WHERE u.id = p_user
       AND ('*' = ANY(r.permissions) OR p_perm = ANY(r.permissions) OR p_perm = ANY(u.page_access))
    UNION ALL
    SELECT 1
      FROM user_roles ur
      JOIN roles r ON r.key = ur.role
     WHERE ur.user_id = p_user
       AND (ur.until IS NULL OR ur.until >= CURRENT_DATE)
       AND NOT r.locked
       AND p_perm = ANY(r.permissions)
  )
$$;

-- Force sign-out: sessions started before this moment are ended on their next
-- click (set when a person's roles, or a role they hold, change).
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_changed_at TIMESTAMPTZ;
