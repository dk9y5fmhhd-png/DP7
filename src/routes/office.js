'use strict';

// Office Users — every VIP-tier customer (100 or more successful deposits, plus
// the customers who were already there before the limit moved)
// on one page, with the total, Active and Inactive counts, a filter and the
// list. Read-only: customers are still assigned from the VIP, Premium VIP and
// High Value pages.
//
// Super Admin: every Office customer. Staff: only the Office customers
// assigned to them, and only of the tiers their role holds (the same wall as
// the three tier pages).

const express = require('express');
const db = require('../db');
const C = require('../lib/customers');
const V = require('../lib/vip-access');
const auth = require('../auth');

// Staff who can hold at least one VIP-tier customer (the new owner must hold the customer's level).
const holders = () => db.rows(
  `SELECT id, name, login_id FROM users
    WHERE is_staff_role(role) AND (${V.TIER_KEYS.map((k) => `user_has_perm(id, '${k}')`).join(' OR ')})
    ORDER BY name`);

const router = express.Router();
const { perOf } = require('../lib/paging');

router.get('/', async (req, res, next) => {
  try {
    const v = await V.viewer(req.session.user);
    if (!v.admin && !v.categories.length) {
      return require('../lib/respond').fail(req, res, 403, {
        title: 'Access denied', heading: 'Access denied',
        message: 'Your account has no access to Office Users. Ask the Super Admin.',
      });
    }
    const q = String(req.query.q || '').trim();
    const status = String(req.query.status || '');
    const tier = V.bySlug(String(req.query.tier || ''));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const params = [v.categories];
    const conds = ['b.vip_category = ANY($1::text[])'];
    if (!v.admin) { params.push(v.id); conds.push(`b.assigned_to = $${params.length}`); }
    const scope = conds.join(' AND ');
    const scopeParams = [...params];

    if (tier) { params.push(tier.category); conds.push(`b.vip_category = $${params.length}`); }
    if (['active', 'new', 'reactivated', 'inactive'].includes(status)) {
      params.push(status); conds.push(`b.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      // Staff never get the number, not even through a search by digits.
      conds.push(v.admin
        ? `(LOWER(b.username) LIKE $${params.length} OR b.mobile LIKE $${params.length})`
        : `LOWER(b.username) LIKE $${params.length}`);
    }
    const where = conds.join(' AND ');

    const totals = await db.row(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE b.status IN ('active', 'reactivated', 'new'))::int AS active_c,
              COUNT(*) FILTER (WHERE b.status = 'inactive')::int AS inactive_c
         FROM customer_board b WHERE ${scope}`,
      scopeParams
    );
    const count = Number(await db.value(`SELECT COUNT(*)::int FROM customer_board b WHERE ${where}`, params));
    const pages = Math.max(1, Math.ceil(count / perOf(req)));
    const safe = Math.min(page, pages);

    const rows = await db.rows(
      `SELECT b.*, lf.action_type AS last_remark, lf.follow_up_on
         FROM customer_board b
         LEFT JOIN latest_followup lf ON lf.uname = LOWER(b.username)
        WHERE ${where}
        ORDER BY CASE WHEN b.status = 'inactive' THEN 0 ELSE 1 END,
                 b.deposit_count DESC, b.username
        LIMIT ${perOf(req)} OFFSET ${(safe - 1) * perOf(req)}`,
      params
    );

    res.render('office', {
      title: 'Office Users',
      page: 'office_users',
      seesAll: v.admin,
      tiers: V.TIERS.filter((t) => v.categories.includes(t.category)),
      tierLabel: Object.fromEntries(V.TIERS.map((t) => [t.category, t.label])),
      rows: rows.map((r) => ({ ...r, mobile_shown: C.maskMobile(r.mobile) })),
      totals, count, pages, pageNo: safe,
      canAssign: v.admin && auth.can(req.session.user, 'office.assign'),
      staff: v.admin && auth.can(req.session.user, 'office.assign') ? await holders() : [],
      filters: { q, status, tier: tier ? tier.slug : '' },
      labels: { STATUS_LABEL: C.STATUS_LABEL },
    });
  } catch (err) {
    next(err);
  }
});

// Move ticked Office Users customers to another user. The new owner must hold each
// customer's level (VIP / Premium VIP / High Value); others are left where they are.
router.post('/assign', auth.requirePerm('office.assign'), async (req, res, next) => {
  const back = req.get('referer') || '/office';
  const flash = (type, message) => { req.session.flash = { type, message }; return res.redirect(back); };
  try {
    const names = [].concat(req.body.username || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    if (!names.length) return flash('error', 'Tick at least one customer.');
    const unassign = req.body.caller_id === 'none';
    let target = null;
    if (!unassign) {
      target = (await holders()).find((u) => u.id === Number(req.body.caller_id));
      if (!target) return flash('error', 'Choose a user who holds Office Users customers.');
    }
    const cats = V.TIERS.map((t) => t.category);
    const found = await db.row(
      `SELECT COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE assigned_to IS NOT DISTINCT FROM $3::int)::int AS same
         FROM customers WHERE vip_category = ANY($1::text[]) AND LOWER(username) = ANY($2::text[])`,
      [cats, names, target ? target.id : null]);
    const out = await db.query(
      `UPDATE customers SET assigned_to = $3
        WHERE vip_category = ANY($1::text[]) AND LOWER(username) = ANY($2::text[])
          AND assigned_to IS DISTINCT FROM $3::int AND ${V.assignableSql('customers', '$3')}`,
      [cats, names, target ? target.id : null]);
    const skipped = found.n - found.same - out.rowCount;
    if (out.rowCount) await require('../lib/cadence').refreshAll().catch(() => null);
    await auth.audit(req, 'office_assign',
      `n=${out.rowCount} skipped=${skipped} → ${target ? target.login_id : 'unassigned'}`);
    if (!out.rowCount && !skipped) return flash('success', 'Nothing to move: they already belong to that user.');
    if (skipped) {
      return flash('error', `${out.rowCount} customers moved to ${target.name}; ${skipped} not moved (this user does not have access to their level).`);
    }
    return flash('success', target
      ? `${out.rowCount} customers moved to ${target.name}.`
      : `${out.rowCount} customers unassigned.`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
