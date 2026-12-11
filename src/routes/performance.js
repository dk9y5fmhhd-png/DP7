'use strict';

// Performance Report — a caller's own work report; the Super Admin sees every
// caller. See lib/caller-report.js.

const express = require('express');
const auth = require('../auth');
const R = require('../lib/caller-report');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const user = req.session.user;
    const all = auth.isSuper(user);
    const range = R.range(req.query);
    const list = await R.callers(range, all ? null : user.id);
    res.render('performance', {
      title: 'Performance Report',
      page: 'caller_report',
      range, list, totals: R.totals(list), all,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
