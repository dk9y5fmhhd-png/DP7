'use strict';

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const settings = require('../settings');
const D = require('../lib/dates');

const router = express.Router();

router.use(auth.requireSuperAdmin);

router.get('/', async (req, res, next) => {
  try {
    const stats = await db.row(
      `SELECT (SELECT COUNT(*)::int FROM deposits) AS deposits,
              (SELECT COUNT(DISTINCT LOWER(username))::int FROM deposits) AS clients,
              (SELECT COUNT(*)::int FROM followups) AS followups,
              (SELECT COUNT(*)::int FROM users) AS users,
              (SELECT MIN(play_date)::text FROM deposits) AS first_date,
              (SELECT MAX(play_date)::text FROM deposits) AS last_date`
    );
    const days = await db.rows(
      `SELECT play_date::text AS d, COUNT(*)::int AS entries, COALESCE(SUM(amount),0)::float8 AS amount
         FROM deposits GROUP BY play_date ORDER BY play_date DESC LIMIT 20`
    );
    res.render('backup', { title: 'Backup', page: 'backup', stats, days });
  } catch (err) {
    next(err);
  }
});

// Settings and levels only. Customer data cannot be downloaded (see lib/no-export).
router.get('/export/settings', async (req, res, next) => {
  try {
    const cfg = await settings.all();
    // Secrets never leave the system in an export.
    for (const key of Object.keys(cfg)) if (key === 'delete_pin' || key.startsWith('telecmi_')) delete cfg[key];
    const levels = await settings.levels();
    await auth.audit(req, 'export', 'settings');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="dp7-settings-${D.todayISO()}.json"`);
    return res.send(JSON.stringify({ settings: cfg, levels }, null, 2));
  } catch (err) {
    next(err);
  }
});

router.post('/delete-day', async (req, res, next) => {
  try {
    const playDate = req.body.play_date;
    const pin = String(req.body.pin || '').trim();
    const realPin = String(await settings.get('delete_pin', '969696'));
    if (!D.isDate(playDate) || pin !== realPin) {
      req.session.flash = { type: 'error', message: 'Wrong date or T-PIN.' };
      return res.redirect('/backup');
    }
    const out = await db.query('DELETE FROM deposits WHERE play_date = $1', [playDate]);
    await auth.audit(req, 'delete_day', `date=${playDate} rows=${out.rowCount}`);
    req.session.flash = { type: 'success', message: `Data for ${playDate} deleted: ${out.rowCount} rows.` };
    res.redirect('/backup');
  } catch (err) {
    next(err);
  }
});

module.exports = router;

