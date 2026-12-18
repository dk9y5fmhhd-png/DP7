'use strict';

// Finance — deposits, withdrawals and the Net Deposit Balance.
//
//   /finance            totals, caller-wise portfolio (Super Admin and HR), customer-wise list
//   /finance/monthly    month by month, with the month before for comparison
//
// Who sees which customers is decided once, in lib/finance.js (scope()).

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const F = require('../lib/finance');
const H = require('../lib/hr-report');

const router = express.Router();

async function common(req) {
  const user = req.session.user;
  const group = auth.isSuper(user) && ['regular', 'office'].includes(req.query.group) ? req.query.group : '';
  const sc = await F.scope(user, group);
  const start = await F.start();
  return { sc, start, group };
}

router.get('/', async (req, res, next) => {
  try {
    const { sc, start, group } = await common(req);
    const lifetime = auth.isSuper(req.session.user);
    // Everyone but the Super Admin sees the current month only.
    const m = lifetime ? F.month(req.query.month) : F.month();
    const query = lifetime ? req.query
      : { ...req.query, sort: F.MONTH_SORTS.includes(req.query.sort) ? req.query.sort : 'm_net_desc' };
    const list = await F.customers(sc, start, m, query);
    res.render('finance', {
      title: 'Finance',
      page: 'finance',
      lifetime,
      scopeKind: sc.kind, group, start, m,
      totals: await F.totals(sc, start, m),
      callers: sc.kind === 'own' ? [] : await F.byCaller(sc, start, m),
      list,
      // HR is not shown who the Office staff are: callers only.
      callerOptions: sc.kind === 'own' ? [] : await db.rows(
        `SELECT u.id, u.name FROM users u WHERE ${sc.kind === 'hr' ? H.CALLERS : 'is_staff_role(u.role)'} ORDER BY u.name`),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/monthly', async (req, res, next) => {
  try {
    // Month-by-month history is the Super Admin's; everyone else has the current month on Finance.
    if (!auth.isSuper(req.session.user)) return res.redirect('/finance');
    const { sc, start, group } = await common(req);
    const m = F.month(req.query.month);
    const prev = F.month(m.prev);
    const [cur, before, series] = await Promise.all([
      F.totals(sc, start, m), F.totals(sc, start, prev), F.months(sc, start),
    ]);
    const list = await F.customers(sc, start, m, { ...req.query, sort: req.query.sort || 'm_net_desc', active: '1' });
    res.render('finance_monthly', {
      title: 'Monthly Report',
      page: 'finance',
      scopeKind: sc.kind, group, start, m, prev,
      cur, before, series, list,
      callers: sc.kind === 'own' ? [] : await F.byCaller(sc, start, m),
    });
  } catch (err) {
    next(err);
  }
});

// Username suggestions for the General report box (Super Admin only).
router.get('/customer/suggest', async (req, res, next) => {
  try {
    if (!auth.isSuper(req.session.user)) return res.status(403).json([]);
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 40);
    if (!q) return res.json([]);
    const like = q.replace(/[\\%_]/g, (c) => '\\' + c);
    const rows = await db.rows(
      `SELECT username FROM customers WHERE LOWER(username) LIKE $1 ESCAPE '\\'
        ORDER BY (LOWER(username) LIKE $2 ESCAPE '\\') DESC, username LIMIT 15`, [`%${like}%`, `${like}%`]);
    res.json(rows.map((r) => r.username));
  } catch (err) {
    next(err);
  }
});

// One customer's all-time deposits and withdrawals. Super Admin only, like the Monthly Report.
router.get('/customer', async (req, res, next) => {
  try {
    if (!auth.isSuper(req.session.user)) return res.redirect('/finance');
    const name = String(req.query.u || '').trim().slice(0, 80);
    if (!name) return res.redirect('/finance');
    const g = await F.general(name);
    if (!g) {
      req.session.flash = { type: 'error', message: 'No customer or deposits found for this username.' };
      return res.redirect('/finance');
    }
    res.render('finance_customer', { title: `General report · ${g.username}`, page: 'finance', g });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
