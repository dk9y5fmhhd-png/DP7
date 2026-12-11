'use strict';

/* Who may see a VIP, Premium VIP or High Value customer.

   - Super Admin sees every customer (someone has to assign them).
   - Anyone else sees a VIP-tier customer only when BOTH are true:
       1. their account has that tier's access ticked on the Users page, and
       2. the customer is assigned to them.
   - Normal customers keep the rules each page already had.

   Tier access is never part of "All pages": it has to be ticked by name.
   The account is read fresh from the database, so a change made on the
   Users page applies on the very next page load, not at the next login. */

const db = require('../db');
const rbac = require('./rbac');

const TIERS = [
  { key: 'vip_customers', category: 'vip', slug: 'vip', label: 'VIP Customer' },
  { key: 'premium_vip', category: 'premium_vip', slug: 'premium', label: 'Premium VIP' },
  { key: 'high_value', category: 'high_value_vip', slug: 'high-value', label: 'High Value' },
];
const TIER_KEYS = TIERS.map((t) => t.key);

const bySlug = (slug) => TIERS.find((t) => t.slug === slug) || null;

/** The viewing account as the VIP rules need it. */
async function viewer(user) {
  if (!user) return { id: 0, admin: false, categories: [] };
  const row = await db.row('SELECT id, role, page_access FROM users WHERE id = $1', [user.id]);
  if (!row) return { id: 0, admin: false, categories: [] };
  const perms = [...(await rbac.permissionsFor(row))];
  // "See ALL VIP" (the Super Admin always): every tier, every customer.
  if (rbac.has(perms, 'vip.all')) return { id: row.id, admin: true, categories: TIERS.map((t) => t.category) };
  return {
    id: row.id,
    admin: false,
    categories: TIERS.filter((t) => rbac.has(perms, t.key)).map((t) => t.category),
  };
}

/**
 * SQL condition: the customer named by `usernameCol` may be shown to `v`.
 * Works on any table that has a username, joined to customers or not.
 */
function visibleSql(v, usernameCol, params) {
  if (v.admin) return 'TRUE';
  params.push(v.id);
  const me = `$${params.length}`;
  params.push(v.categories);
  const cats = `$${params.length}::text[]`;
  return `NOT EXISTS (
    SELECT 1 FROM customers hv
     WHERE LOWER(hv.username) = LOWER(${usernameCol})
       AND hv.vip_category <> 'normal'
       AND NOT (hv.vip_category = ANY(${cats}) AND hv.assigned_to IS NOT DISTINCT FROM ${me}))`;
}

/**
 * Same rule as visibleSql, with no placeholders: the viewer's id (an integer
 * read from the database) and the fixed tier names are written into the text.
 * For SQL that is reused with different parameter lists.
 */
function visibleInline(v, usernameCol) {
  if (v.admin) return 'TRUE';
  const cats = v.categories.filter((c) => TIERS.some((t) => t.category === c)).map((c) => `'${c}'`).join(',') || "''";
  return `NOT EXISTS (
    SELECT 1 FROM customers hv
     WHERE LOWER(hv.username) = LOWER(${usernameCol})
       AND hv.vip_category <> 'normal'
       AND NOT (hv.vip_category IN (${cats}) AND hv.assigned_to IS NOT DISTINCT FROM ${Number(v.id) || 0}))`;
}

/**
 * For lists already limited to "assigned to me" (`meParam` is that user's id
 * placeholder): drop VIP-tier customers whose tier the account lacks.
 * Needs no extra parameters.
 */
function ownedVisibleSql(alias, meParam) {
  const cases = TIERS.map((t) => `WHEN '${t.category}' THEN '${t.key}'`).join(' ');
  return `(${alias}.vip_category = 'normal' OR user_has_perm(${meParam}::int, 'vip.all')
    OR user_has_perm(${meParam}::int, CASE ${alias}.vip_category ${cases} END))`;
}

/**
 * SQL condition for an assignment write: customer `alias` may be given to the
 * user in `callerParam` (a placeholder; NULL means "unassign", always allowed).
 * A VIP-tier customer only goes to a Super Admin or to staff with that tier.
 */
function assignableSql(alias, callerParam) {
  const cases = TIERS.map((t) => `WHEN '${t.category}' THEN '${t.key}'`).join(' ');
  return `(${alias}.vip_category = 'normal' OR ${callerParam}::int IS NULL
    OR user_has_perm(${callerParam}::int, CASE ${alias}.vip_category ${cases} END))`;
}

/** Lower-case usernames of VIP-tier customers `v` may not see ([] for Super Admin). */
async function hiddenNames(v) {
  if (v.admin) return [];
  const rows = await db.rows(
    `SELECT LOWER(username) AS u FROM customers
      WHERE vip_category <> 'normal'
        AND NOT (vip_category = ANY($1::text[]) AND assigned_to IS NOT DISTINCT FROM $2)`,
    [v.categories, v.id]
  );
  return rows.map((r) => r.u);
}

/** Same rule for one customer row already loaded (needs vip_category, assigned_to). */
function canSee(v, c) {
  if (!c) return false;
  if (v.admin) return true;
  if (!c.vip_category || c.vip_category === 'normal') return true;
  return v.categories.includes(c.vip_category) && c.assigned_to === v.id;
}

/**
 * Every VIP-tier customer goes to that tier's VIP office staff — the staff
 * accounts with the tier ticked. A customer who just became VIP (or Premium,
 * or High Value), is unassigned, or sits with someone who is not VIP office
 * staff for their tier is moved to the VIP office member with the fewest
 * customers of that tier. Customers already with VIP office staff stay put.
 *
 * Runs after every customer sync and whenever VIP access changes on Users.
 * A tier with no VIP office staff is left alone; its page shows the warning.
 * @returns {Promise<{moved: number, byTier: Object}>}
 */
async function autoAssign() {
  const byTier = {};
  let moved = 0;
  for (const t of TIERS) {
    const staff = await db.rows(
      `SELECT u.id,
              (SELECT COUNT(*)::int FROM customers c
                WHERE c.vip_category = $1 AND c.assigned_to = u.id) AS load
         FROM users u
        WHERE is_staff_role(u.role) AND user_has_perm(u.id, $2)
        ORDER BY u.id`,
      [t.category, t.key]
    );
    if (!staff.length) { byTier[t.category] = 0; continue; }

    const waiting = await db.rows(
      `SELECT id FROM customers
        WHERE vip_category = $1 AND blacklisted_at IS NULL
          AND (assigned_to IS NULL OR NOT (assigned_to = ANY($2::int[])))
        ORDER BY deposit_count DESC, id`,
      [t.category, staff.map((s) => s.id)]
    );
    const plan = new Map(staff.map((s) => [s.id, []]));
    for (const c of waiting) {
      const next = staff.reduce((a, b) => (b.load < a.load ? b : a));
      plan.get(next.id).push(c.id);
      next.load++;
    }
    for (const [uid, ids] of plan) {
      if (!ids.length) continue;
      const out = await db.query('UPDATE customers SET assigned_to = $1 WHERE id = ANY($2::int[])', [uid, ids]);
      moved += out.rowCount;
      if (out.rowCount) {
        await require('./notify').notify({
          userIds: [uid], kind: 'vip_assigned',
          title: out.rowCount === 1 ? `1 new ${t.label} customer assigned to you` : `${out.rowCount} new ${t.label} customers assigned to you`,
          body: `Open ${t.label} to call them.`,
          link: `/vip/${t.slug}`,
        });
      }
    }
    byTier[t.category] = waiting.length;
  }
  if (moved) await require('./cadence').refreshAll().catch(() => null);
  return { moved, byTier };
}

module.exports = { autoAssign, TIERS, TIER_KEYS, bySlug, viewer, visibleSql, visibleInline, ownedVisibleSql, assignableSql, hiddenNames, canSee };
