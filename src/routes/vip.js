'use strict';

// VIP Customer / Premium VIP / High Value — one page per tier.
//
// Super Admin: every customer of the tier, and assigns them — only to staff
// whose account has that tier ticked.
// Staff with the tier ticked: only the customers of that tier assigned to them.
// Everyone else: the page is refused (see auth.can — tiers are never part of
// "All pages").

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const C = require('../lib/customers');
const V = require('../lib/vip-access');

const router = express.Router();

const { perOf } = require('../lib/paging');

function tierGuard(req, res, next) {
  const tier = V.bySlug(req.params.slug);
  if (!tier) return next('route');
  if (!req.session.user) {
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  if (!auth.can(req.session.user, tier.key)) {
    return require('../lib/respond').fail(req, res, 403, {
      title: 'Access denied',
      heading: 'Access denied',
      message: `Your account has no access to ${tier.label} customers. Ask the Super Admin.`,
    });
  }
  req.tier = tier;
  next();
}

// Staff who may hold customers of this tier.
async function tierStaff(tier) {
  return db.rows(
    `SELECT id, name, login_id FROM users
      WHERE is_staff_role(role) AND user_has_perm(id, $1)
      ORDER BY name`,
    [tier.key]
  );
}

router.get('/:slug', tierGuard, async (req, res, next) => {
  try {
    const tier = req.tier;
    const v = await V.viewer(req.session.user);
    const q = String(req.query.q || '').trim();
    const status = String(req.query.status || '');
    const caller = String(req.query.caller || '');
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const params = [tier.category];
    const conds = ['b.vip_category = $1'];
    if (!v.admin) { params.push(v.id); conds.push(`b.assigned_to = $${params.length}`); }
    const scope = conds.join(' AND ');
    const scopeParams = [...params];

    if (status) { params.push(status); conds.push(`b.status = $${params.length}`); }
    if (v.admin && caller === 'none') conds.push('b.assigned_to IS NULL');
    else if (v.admin && caller) { params.push(Number(caller)); conds.push(`b.assigned_to = $${params.length}`); }
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      // Callers never get the number, not even through a search by digits.
      conds.push(v.admin
        ? `(LOWER(b.username) LIKE $${params.length} OR b.mobile LIKE $${params.length})`
        : `LOWER(b.username) LIKE $${params.length}`);
    }
    const where = conds.join(' AND ');

    const totals = await db.row(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE b.status IN ('active', 'reactivated', 'new'))::int AS active_c,
              COUNT(*) FILTER (WHERE b.status = 'inactive')::int AS inactive_c,
              COUNT(*) FILTER (WHERE b.assigned_to IS NULL)::int AS unassigned,
              COUNT(*) FILTER (WHERE b.assigned_to IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM users u WHERE u.id = b.assigned_to
                   AND user_has_perm(u.id, $${scopeParams.length + 1})))::int AS no_access,
              COALESCE(SUM(b.deposit_amount), 0)::float8 AS amount
         FROM customer_board b
        WHERE ${scope}`,
      [...scopeParams, tier.key]
    );

    const count = Number(await db.value(`SELECT COUNT(*)::int FROM customer_board b WHERE ${where}`, params));
    const pages = Math.max(1, Math.ceil(count / perOf(req)));
    const safe = Math.min(page, pages);

    const rows = await db.rows(
      `SELECT b.*, lf.action_type AS last_remark, lf.follow_up_on,
              user_has_perm(u.id, $${params.length + 1}) AS caller_has_access
         FROM customer_board b
         LEFT JOIN users u ON u.id = b.assigned_to
         LEFT JOIN latest_followup lf ON lf.uname = LOWER(b.username)
        WHERE ${where}
        ORDER BY CASE WHEN b.status = 'inactive' THEN 0 ELSE 1 END,
                 b.deposit_count DESC, b.username
        LIMIT ${perOf(req)} OFFSET ${(safe - 1) * perOf(req)}`,
      [...params, tier.key]
    );

    res.render('vip', {
      title: tier.label,
      page: tier.key,
      tier,
      isAdmin: v.admin && auth.can(req.session.user, `${tier.key}.assign`),
      seesAll: v.admin,
      rows: rows.map((r) => ({ ...r, mobile_shown: C.maskMobile(r.mobile) })),
      totals, count, page: safe, pages,
      staff: v.admin ? await tierStaff(tier) : [],
      filters: { q, status, caller },
      labels: { STATUS_LABEL: C.STATUS_LABEL },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:slug/assign', tierGuard, (req, res, next) => auth.requirePerm(`${req.tier.key}.assign`)(req, res, next), async (req, res, next) => {
  const tier = req.tier;
  const back = `/vip/${tier.slug}`;
  try {
    const names = [].concat(req.body.username || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    const unassign = req.body.caller_id === 'none';
    const callerId = Number(req.body.caller_id);
    if (!names.length) {
      req.session.flash = { type: 'error', message: 'Tick at least one customer.' };
      return res.redirect(back);
    }

    let target = null;
    if (!unassign) {
      target = (await tierStaff(tier)).find((u) => u.id === callerId);
      if (!target) {
        req.session.flash = { type: 'error', message: `Pick a staff member who has ${tier.label} access.` };
        return res.redirect(back);
      }
    }

    // Only customers of this tier — a ticked username from another tier is ignored.
    const out = await db.query(
      `UPDATE customers SET assigned_to = $1
        WHERE vip_category = $2 AND LOWER(username) = ANY($3::text[])`,
      [target ? target.id : null, tier.category, names]
    );
    await require('../lib/cadence').refreshAll().catch(() => null);
    await auth.audit(req, 'vip_assign',
      `${tier.category} n=${out.rowCount} → ${target ? target.login_id : 'unassigned'}`);
    req.session.flash = {
      type: 'success',
      message: target
        ? `${out.rowCount} ${tier.label} customers assigned to ${target.name}.`
        : `${out.rowCount} ${tier.label} customers unassigned.`,
    };
    res.redirect(back);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
