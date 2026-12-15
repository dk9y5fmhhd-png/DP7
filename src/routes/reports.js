'use strict';

const express = require('express');
const auth = require('../auth');
const R = require('../lib/reports');
const D = require('../lib/dates');
const V = require('../lib/vip-access');

const router = express.Router();

const { perOf } = require('../lib/paging');

function intOr(value, fallback = 1) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/* ---------------- Client reports ---------------- */

async function buildClientReport(req) {
  const date = D.isDate(req.query.date) ? req.query.date : D.todayISO();
  return R.clientReport({
    date,
    levelId: req.query.level ? Number(req.query.level) : null,
    quiet: req.query.quiet || 'today',
    dupsOnly: req.query.dups === '1',
    page: intOr(req.query.page, 1),
    perPage: perOf(req),
    viewer: await V.viewer(req.session.user),
  }).then((data) => ({ ...data, date }));
}

router.get('/', auth.requirePage('reports'), async (req, res, next) => {
  try {
    const data = await buildClientReport(req);
    const levels = await R.levelMap();
    res.render('reports', {
      title: 'Client Reports',
      page: 'reports',
      data,
      levels: levels.list,
      filters: {
        date: data.date,
        level: req.query.level || '',
        quiet: req.query.quiet || 'today',
        dups: req.query.dups === '1',
      },
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- Level report ---------------- */

async function buildLevelReport(req) {
  return R.levelReport({
    levelId: req.query.level ? Number(req.query.level) : null,
    dupsOnly: req.query.dups === '1',
    sort: req.query.sort || 'total_desc',
    page: intOr(req.query.page, 1),
    perPage: perOf(req),
    viewer: await V.viewer(req.session.user),
  });
}

router.get('/level', auth.requirePage('level_report'), async (req, res, next) => {
  try {
    const data = await buildLevelReport(req);
    const levels = await R.levelMap();
    res.render('level_report', {
      title: 'Level Report',
      page: 'level_report',
      data,
      levels: levels.list,
      filters: { level: req.query.level || '', dups: req.query.dups === '1', sort: req.query.sort || 'total_desc' },
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- Cohorts ---------------- */

const COHORT_ROUTES = {
  '/daily': { kind: 'daily', perm: 'daily_report', page: 'daily_report' },
  '/weekly': { kind: 'weekly', perm: 'weekly_report', page: 'weekly_report' },
  '/biweekly': { kind: 'biweekly', perm: 'biweekly_report', page: 'biweekly_report' },
  '/monthly': { kind: 'monthly', perm: 'monthly_report', page: 'monthly_report' },
};

for (const [path, cfg] of Object.entries(COHORT_ROUTES)) {
  router.get(path, auth.requirePage(cfg.perm), async (req, res, next) => {
    try {
      const anchor = D.isDate(req.query.d) ? req.query.d : D.todayISO();
      const data = await R.cohortReport({
        kind: cfg.kind,
        anchor,
        dupsOnly: req.query.dups === '1',
        page: intOr(req.query.page, 1),
        perPage: perOf(req),
        viewer: await V.viewer(req.session.user),
      });
      res.render('cohort', {
        title: data.meta.title,
        page: cfg.page,
        data,
        filters: { d: anchor, dups: req.query.dups === '1' },
        prevAnchor: D.shiftPeriod(cfg.kind, anchor, -1),
        nextAnchor: D.shiftPeriod(cfg.kind, anchor, 1),
        isCurrent: cfg.kind === 'daily' ? anchor >= D.todayISO() : false,
      });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = router;

