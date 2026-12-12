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

module.exports = router;
