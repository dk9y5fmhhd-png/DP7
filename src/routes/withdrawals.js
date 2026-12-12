'use strict';

// Withdrawal upload — Super Admin only. Read the file, show a preview, save
// only on "Save". The UTR keeps the same withdrawal from being counted twice.

const express = require('express');
const multer = require('multer');
const auth = require('../auth');
const W = require('../lib/withdrawals');
const F = require('../lib/finance');
const D = require('../lib/dates');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (/\.(xlsx|xlsm|xls|csv|txt)$/i.test(file.originalname || '')) return cb(null, true);
    cb(new Error('Only .xlsx or .csv files are supported.'));
  },
});

async function page(req, res, extra = {}) {
  res.render('withdrawals', {
    title: 'Withdrawal Upload',
    page: 'withdrawals',
    start: await F.start(),
    history: await W.history(),
    flash: req.session.flash || null,
    preview: null,
    today: D.todayISO(),
    ...extra,
  });
  delete req.session.flash;
}

router.get('/', async (req, res, next) => {
  try {
    await page(req, res);
  } catch (err) {
    next(err);
  }
});

router.post('/preview', (req, res, next) => {
  upload.single('file')(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        req.session.flash = { type: 'error', message: uploadErr.message };
        return res.redirect('/withdrawals');
      }
      if (!auth.verifyCsrf(req)) return auth.rejectCsrf(res);
      if (!req.file) {
        req.session.flash = { type: 'error', message: 'Choose a file.' };
        return res.redirect('/withdrawals');
      }
      const out = await W.stage(req.file.buffer, req.file.originalname, req.session.user.id);
      await page(req, res, { preview: out });
    } catch (err) {
      next(err);
    }
  });
});

router.post('/confirm', async (req, res, next) => {
  try {
    const out = await W.confirm(req.body.batch, req.session.user.id);
    if (!out) {
      req.session.flash = { type: 'error', message: 'That file is no longer waiting. Choose it again.' };
    } else {
      await auth.audit(req, 'withdrawals_upload', `batch=${req.body.batch} saved=${out.inserted} skipped=${out.skipped}`);
      req.session.flash = {
        type: 'success',
        message: out.skipped
          ? `${out.inserted} withdrawals saved, ${out.skipped} already there and skipped.`
          : `${out.inserted} withdrawals saved.`,
      };
    }
    res.redirect('/withdrawals');
  } catch (err) {
    next(err);
  }
});

router.post('/cancel', async (req, res, next) => {
  try {
    await W.cancel(req.body.batch);
    res.redirect('/withdrawals');
  } catch (err) {
    next(err);
  }
});

router.post('/start', async (req, res, next) => {
  try {
    if (!D.isDate(req.body.start)) {
      req.session.flash = { type: 'error', message: 'Enter a date.' };
    } else {
      await F.setStart(req.body.start);
      await auth.audit(req, 'finance_start', req.body.start);
      req.session.flash = { type: 'success', message: `Deposits and withdrawals are now counted from ${req.body.start}.` };
    }
    res.redirect('/withdrawals');
  } catch (err) {
    next(err);
  }
});

router.post('/:batch/remove', async (req, res, next) => {
  try {
    const n = await W.removeBatch(req.params.batch);
    await auth.audit(req, 'withdrawals_remove', `batch=${req.params.batch} rows=${n}`);
    req.session.flash = { type: 'success', message: `${n} withdrawals removed.` };
    res.redirect('/withdrawals');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
