'use strict';

// Wrong Number — customers whose latest remark is "Wrong Number". Only the
// admin (the people given this page) corrects the number, with the pencil.
// Correcting it clears the mark; the change is logged with the old number.

const express = require('express');
const auth = require('../auth');
const B = require('../lib/blacklist');
const D = require('../lib/dates');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const data = await B.wrongNumbers(req.query);
    res.render('wrong_numbers', {
      title: 'Wrong Numbers',
      page: 'wrong_numbers',
      data,
      canEdit: auth.can(req.session.user, 'wrong_numbers.edit'),
      flash: req.session.flash || null,
    });
    delete req.session.flash;
  } catch (err) {
    next(err);
  }
});

router.get('/export.xlsx', async (req, res, next) => {
  try {
    const wb = await B.wrongNumbersWorkbook(req.query, { lifetime: auth.isSuper(req.session.user) });
    await auth.audit(req, 'wrong_numbers_export', '');
    await B.send(res, wb, `wrong-numbers-${D.todayISO()}.xlsx`);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/mobile', auth.requirePerm('wrong_numbers.edit'), async (req, res, next) => {
  try {
    const mobile = B.cleanMobile(req.body.mobile);
    if (!mobile) {
      req.session.flash = { type: 'error', message: 'Enter a 10-digit mobile number.' };
      return res.redirect(req.get('referer') || '/wrong-numbers');
    }
    const prev = await B.fixMobile(req.params.id, mobile);
    if (!prev) {
      req.session.flash = { type: 'error', message: 'Customer not found.' };
      return res.redirect('/wrong-numbers');
    }
    await auth.audit(req, 'mobile_fix', `${prev.username}: ${prev.mobile || '(none)'} -> ${mobile}`);
    req.session.flash = { type: 'success', message: `Mobile number of ${prev.username} corrected.` };
    res.redirect('/wrong-numbers');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
