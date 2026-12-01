-- ============================================================
-- DP7 v5.4 — roles and permissions (RBAC)
--
-- A role = a name + a list of permission keys + whether its people can be
-- given customers. The three built-in roles are seeded with exactly the
-- access they had before, so nothing changes for anyone on the day this
-- runs. Safe to run repeatedly: built-in rows are only inserted, never
-- overwritten, so edits made on the Roles page are kept.
-- ============================================================

CREATE TABLE IF NOT EXISTS roles (
  key             TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  permissions     TEXT[] NOT NULL DEFAULT '{}',
  takes_customers BOOLEAN NOT NULL DEFAULT FALSE,
  built_in        BOOLEAN NOT NULL DEFAULT FALSE,
  locked          BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO roles (key, name, description, permissions, takes_customers, built_in, locked) VALUES
  ('super_admin', 'Super Admin', 'Everything. Cannot be changed.', '{*}', FALSE, TRUE, TRUE),
  ('admin', 'Staff', 'Callers. Pages are ticked per person on the Users page.', '{}', TRUE, TRUE, FALSE),
  ('hr', 'HR', 'Staff activity, WhatsApp numbers and read-only history, login approvals.',
     '{hr_report,wa_numbers,wa_history,approvals}', FALSE, TRUE, FALSE)
ON CONFLICT (key) DO NOTHING;

-- Keep "who approves logins" from Settings → Security on the first run.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM settings WHERE key = 'login_approvers' AND value = '"super_admin"'::jsonb)
     AND NOT EXISTS (SELECT 1 FROM roles WHERE key = 'hr' AND updated_at > created_at) THEN
    UPDATE roles SET permissions = array_remove(permissions, 'approvals') WHERE key = 'hr';
  END IF;
END $$;

-- users.role now points at a role instead of a fixed list.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'role'
     WHERE c.conrelid = 'users'::regclass AND c.contype = 'c' AND c.conkey = ARRAY[a.attnum]
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', r.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_role_fk') THEN
    ALTER TABLE users ADD CONSTRAINT users_role_fk FOREIGN KEY (role) REFERENCES roles(key) ON UPDATE CASCADE;
  END IF;
END $$;

-- The same rule as the app (src/lib/rbac.js), for use inside SQL.
-- Role permissions + the person's ticked pages; '*' is everything.
CREATE OR REPLACE FUNCTION user_has_perm(p_user INTEGER, p_perm TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT '*' = ANY(r.permissions) OR p_perm = ANY(r.permissions) OR p_perm = ANY(u.page_access)
      FROM users u JOIN roles r ON r.key = u.role
     WHERE u.id = p_user), FALSE)
$$;

-- People in this role can be given customers (callers).
CREATE OR REPLACE FUNCTION is_staff_role(p_role TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT takes_customers FROM roles WHERE key = p_role), FALSE)
$$;

-- VIP assignment guard, now on permissions: a VIP-tier customer goes only to
-- someone who has that tier (the Super Admin has every permission).
CREATE OR REPLACE FUNCTION customers_vip_assign_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.assigned_to IS NULL OR COALESCE(NEW.vip_category, 'normal') = 'normal' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.assigned_to IS NOT DISTINCT FROM OLD.assigned_to THEN
    RETURN NEW;
  END IF;
  IF user_has_perm(NEW.assigned_to, vip_tier_key(NEW.vip_category)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'VIP customer % (%) cannot be assigned to user % without % access',
    NEW.username, NEW.vip_category, NEW.assigned_to, vip_tier_key(NEW.vip_category)
    USING ERRCODE = 'check_violation';
END
$$;
