-- ============================================================
-- DP7 v5.5 — access through roles only
--
-- Until now a person had their role's permissions PLUS pages ticked for them
-- on the Users page. From now on access comes from the role alone. So that
-- nobody gains or loses anything, every different set of ticks becomes a role
-- of its own ("Staff · customers, mycalls"), its people move to it, and their
-- ticks are cleared. Rename or merge these roles in Settings → Roles &
-- permissions. Safe to run repeatedly: once ticks are cleared it does nothing.
-- ============================================================

DO $$
DECLARE
  g RECORD;
  base RECORD;
  ticks TEXT[];
  perms TEXT[];
  new_key TEXT;
  all_pages CONSTANT TEXT[] := ARRAY['dashboard','customers','newclients','priority','mycalls','due','calls','whatsapp',
    'upload','adddata','reports','level_report','daily_report','weekly_report','biweekly_report','monthly_report'];
BEGIN
  FOR g IN
    SELECT u.role, (SELECT ARRAY(SELECT DISTINCT x FROM unnest(u.page_access) x ORDER BY x)) AS pa
      FROM users u
      JOIN roles r ON r.key = u.role
     WHERE cardinality(u.page_access) > 0 AND NOT r.locked
     GROUP BY 1, 2
  LOOP
    SELECT * INTO base FROM roles WHERE key = g.role;
    -- "All pages" meant the ordinary pages (never VIP tiers or admin pages).
    ticks := ARRAY(SELECT DISTINCT x FROM unnest(
               g.pa || CASE WHEN 'all' = ANY(g.pa) THEN all_pages ELSE '{}'::TEXT[] END) x
             WHERE x <> 'all' ORDER BY x);
    perms := ARRAY(SELECT DISTINCT x FROM unnest(base.permissions || ticks) x ORDER BY x);
    new_key := left(g.role || '_' || substr(md5(array_to_string(perms, ',')), 1, 8), 60);
    INSERT INTO roles (key, name, description, permissions, takes_customers, built_in, locked)
    VALUES (new_key,
            CASE WHEN 'all' = ANY(g.pa) AND cardinality(g.pa) = 1 THEN base.name || ' · all pages'
                 WHEN length(base.name || ' · ' || array_to_string(ticks, ', ')) <= 60
                   THEN base.name || ' · ' || array_to_string(ticks, ', ')
                 ELSE base.name || ' · ' || cardinality(ticks) || ' pages (' || substr(md5(array_to_string(perms, ',')), 1, 4) || ')' END,
            'Made from the pages that were ticked per person. Rename it as you like.',
            perms, base.takes_customers, FALSE, FALSE)
    ON CONFLICT (key) DO NOTHING;
    UPDATE users u SET role = new_key, page_access = '{}'
     WHERE u.role = g.role
       AND (SELECT ARRAY(SELECT DISTINCT x FROM unnest(u.page_access) x ORDER BY x)) = g.pa;
  END LOOP;
END $$;
