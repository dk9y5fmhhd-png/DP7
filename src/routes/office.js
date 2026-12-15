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
      filters: { q, status, tier: tier ? tier.slug : '' },
      labels: { STATUS_LABEL: C.STATUS_LABEL },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
