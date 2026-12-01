-- ============================================================
-- ONLY for going back to the code from before roles (PR #2 and earlier).
-- NOT part of the migrations. Run it by hand, once, BEFORE deploying the old
-- code:  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/rollback-roles.sql
--
-- The old code knows three roles (super_admin, admin, hr) plus pages ticked per
-- person, and its migration fails while anyone has another role. This puts
-- every person back: their pages come from the roles they hold now (main role
-- and extra roles still in date). Per-button permissions do not exist in the
-- old code. Nothing else is deleted: the new tables stay and are ignored.
-- ============================================================

BEGIN;

WITH old_pages(p) AS (
  VALUES ('dashboard'),('customers'),('newclients'),('priority'),('mycalls'),('due'),('calls'),('whatsapp'),
         ('upload'),('adddata'),('reports'),('level_report'),('daily_report'),('weekly_report'),
         ('biweekly_report'),('monthly_report'),('vip_customers'),('premium_vip'),('high_value')
),
moved AS (
  SELECT u.id, ARRAY(
           SELECT DISTINCT x.p
             FROM (SELECT unnest(r.permissions) AS p FROM roles r WHERE r.key = u.role
                   UNION ALL
                   SELECT unnest(r.permissions) FROM user_roles ur JOIN roles r ON r.key = ur.role
                    WHERE ur.user_id = u.id AND (ur.until IS NULL OR ur.until >= CURRENT_DATE)) x
             JOIN old_pages o ON o.p = x.p
            ORDER BY 1) AS pages
    FROM users u
   WHERE u.role NOT IN ('super_admin', 'hr')
)
UPDATE users u SET role = 'admin', page_access = m.pages
  FROM moved m WHERE m.id = u.id;

COMMIT;
