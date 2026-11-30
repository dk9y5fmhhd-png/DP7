-- ============================================================
-- DP7 v5.1 — HR role
--
-- HR sees only the staff activity report (calls, remarks, logins per
-- employee). No customers, deposits or settings. Safe to run repeatedly.
-- ============================================================

-- The fixed role list (admin / super_admin / hr). Once roles live in their own
-- table (schema v5.4) users.role points at it instead, so this only runs on a
-- database that does not have the roles table yet.
DO $$
DECLARE
  r RECORD;
BEGIN
  IF to_regclass('public.roles') IS NOT NULL THEN
    RETURN;
  END IF;
  -- Drop every CHECK rule on users.role, whatever it is called: an older
  -- database may name it differently, and a left-over rule that only allows
  -- admin / super_admin would make creating an HR user fail.
  FOR r IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'role'
     WHERE c.conrelid = 'users'::regclass
       AND c.contype = 'c'
       AND c.conkey = ARRAY[a.attnum]
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', r.conname);
  END LOOP;
  ALTER TABLE users ADD CONSTRAINT users_role_check
    CHECK (role IN ('admin', 'super_admin', 'hr'));
END $$;

-- The HR report reads logins per day from the audit log.
CREATE INDEX IF NOT EXISTS audit_log_action_day_idx ON audit_log (action, created_at DESC);

-- ============================================================
-- VIP tiers: a VIP / Premium VIP / High Value customer can be assigned only
-- to a Super Admin or to staff whose account has that tier ticked
-- (users.page_access contains vip_customers / premium_vip / high_value).
--
-- The app already checks this on every assignment; this trigger is the
-- backstop so no code path can get it wrong. Only fires when assigned_to is
-- set or changed — a customer who later becomes VIP is not blocked here (the
-- VIP page flags them for reassignment instead).
-- ============================================================

CREATE OR REPLACE FUNCTION vip_tier_key(p_category TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_category
           WHEN 'vip' THEN 'vip_customers'
           WHEN 'premium_vip' THEN 'premium_vip'
           WHEN 'high_value_vip' THEN 'high_value'
         END
$$;

-- Replaced in schema v5.4 by a permission-based version once roles exist.
CREATE OR REPLACE FUNCTION customers_vip_assign_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.assigned_to IS NULL OR COALESCE(NEW.vip_category, 'normal') = 'normal' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.assigned_to IS NOT DISTINCT FROM OLD.assigned_to THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM users u
     WHERE u.id = NEW.assigned_to
       AND (u.role = 'super_admin'
            OR (u.role = 'admin' AND vip_tier_key(NEW.vip_category) = ANY(u.page_access)))
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'VIP customer % (%) cannot be assigned to user % without % access',
    NEW.username, NEW.vip_category, NEW.assigned_to, vip_tier_key(NEW.vip_category)
    USING ERRCODE = 'check_violation';
END
$$;

DROP TRIGGER IF EXISTS customers_vip_assign_guard ON customers;
CREATE TRIGGER customers_vip_assign_guard
  BEFORE INSERT OR UPDATE OF assigned_to ON customers
  FOR EACH ROW EXECUTE FUNCTION customers_vip_assign_guard();
