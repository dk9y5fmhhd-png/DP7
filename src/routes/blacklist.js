'use strict';

// Blacklist — customers a caller marked "Fake". Nothing is deleted: the admin
// sees who, when and why, can filter, download everything in Excel and
// restore a customer who was marked by mistake. The full mobile number is
// shown here (and in the Excel) — nowhere else.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const B = require('../lib/blacklist');
const D = require('../lib/dates');

const router = express.Router();

async function markers() {
  return db.rows(
    `SELECT DISTINCT u.id, u.name FROM users u
      WHERE u.id IN (SELECT blacklisted_by FROM customers WHERE blacklisted_by IS NOT NULL
                     UNION SELECT caller_id FROM remark_events WHERE action_type = 'Fake' AND caller_id IS NOT NULL)
      ORDER BY u.name`
  );
}

router.get('/', async (req, res, next) => {
  try {
    const data = await B.list(req.query);
    const earlier = await B.deletedEarlier(req.query, 200);
    await auth.audit(req, 'blacklist_view', `n=${data.count}`);
    res.render('blacklist', {
      title: 'Blacklist',
      page: 'blacklist',
      stats: await B.stats(),
      data, earlier, markers: await markers(),
      today: D.todayISO(),
      flash: req.session.flash || null,
    });
    delete req.session.flash;
  } catch (err) {
    next(err);
  }
});

router.get('/export.xlsx', async (req, res, next) => {
  try {
    const wb = await B.blacklistWorkbook(req.query, { lifetime: auth.isSuper(req.session.user) });
    await auth.audit(req, 'blacklist_export', JSON.stringify({ from: req.query.from || '', to: req.query.to || '' }));
    await B.send(res, wb, `blacklist-${D.todayISO()}.xlsx`);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/restore', auth.requirePerm('blacklist.restore'), async (req, res, next) => {
  try {
    const name = await B.restore(req.params.id);
    if (name) await auth.audit(req, 'blacklist_restore', name);
    req.session.flash = name
      ? { type: 'success', message: `${name} is no longer blacklisted.` }
      : { type: 'error', message: 'That customer is not on the Blacklist.' };
    res.redirect('/blacklist');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
