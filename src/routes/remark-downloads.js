'use strict';

// Excel downloads of customers by their latest remark. Permission: remark_downloads.

const express = require('express');
const auth = require('../auth');
const V = require('../lib/vip-access');
const B = require('../lib/blacklist');
const D = require('../lib/dates');
const R = require('../lib/remark-export');
const respond = require('../lib/respond');

const PREVIEW = 100;
const router = express.Router();
router.use(auth.requirePerm('remark_downloads'));

router.get('/', async (req, res, next) => {
  try {
    const viewer = await V.viewer(req.session.user);
    const data = await R.counts(req.query, viewer);
    const list = R.bySlug(String(req.query.list || '')) || R.LISTS[0];
    const total = data.counts.find((c) => c.key === list.key).n;
    const rows = await R.preview(list, req.query, viewer, PREVIEW);
    res.render('remark_downloads', {
      title: 'Remarks', page: 'followups', data, list, rows, total, PREVIEW, lifetime: auth.isSuper(req.session.user),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/file/:slug', async (req, res, next) => {
  try {
    const list = R.bySlug(req.params.slug);
    if (!list) return respond.fail(req, res, 404, { title: 'Not found', heading: 'Not found', message: 'No such list.' });
    const { wb, count } = await R.workbook(list, req.query, await V.viewer(req.session.user), { lifetime: auth.isSuper(req.session.user) });
    await auth.audit(req, 'remark_download', `${list.key} rows=${count} from=${req.query.from || ''} to=${req.query.to || ''}`);
    await B.send(res, wb, `${list.slug}-${D.todayISO()}.xlsx`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
