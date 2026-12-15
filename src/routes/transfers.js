'use strict';

// Transfers: callers send a customer to the language caller; the Admin sees
// the history. See lib/transfer.js.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const D = require('../lib/dates');
const T = require('../lib/transfer');

const router = express.Router();
const { perOf } = require('../lib/paging');

router.get('/', async (req, res, next) => {
  try {
    const today = D.todayISO();
    const from = D.isDate(req.query.from) ? req.query.from : D.addDays(today, -30);
    const to = D.isDate(req.query.to) ? req.query.to : today;
    const by = /^\d+$/.test(String(req.query.by || '')) ? Number(req.query.by) : null;
    const q = String(req.query.q || '').trim().slice(0, 60);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const conds = ['t.transferred_on BETWEEN $1::date AND $2::date'];
    const params = [from, to];
    if (by) { params.push(by); conds.push(`t.from_user_id = $${params.length}`); }
    if (q) { params.push(`%${q.toLowerCase()}%`); conds.push(`LOWER(t.username) LIKE $${params.length}`); }
    const where = conds.join(' AND ');

    const total = Number(await db.value(`SELECT COUNT(*)::int FROM customer_transfers t WHERE ${where}`, params));
    const rows = await db.rows(
      `SELECT t.id, t.username, t.from_name, t.to_name, t.language, t.note,
              t.transferred_on::text AS transferred_on, t.effective_on::text AS effective_on, t.created_at
         FROM customer_transfers t WHERE ${where}
        ORDER BY t.id DESC LIMIT ${perOf(req)} OFFSET ${(page - 1) * perOf(req)}`,
      params
    );
    const senders = await db.rows(
      `SELECT DISTINCT from_user_id AS id, from_name AS name FROM customer_transfers
        WHERE from_user_id IS NOT NULL ORDER BY from_name`);
    const byCaller = await db.rows(
      `SELECT from_name AS name, COUNT(*)::int AS n FROM customer_transfers t
        WHERE ${where} GROUP BY from_name ORDER BY n DESC, from_name`, params);
    const staff = await db.rows(
      `SELECT id, name FROM users WHERE role = 'super_admin' OR is_staff_role(role) ORDER BY name`);

    res.render('transfers', {
      title: 'Transfers',
      page: 'transfers',
      rows, total, pages: Math.max(1, Math.ceil(total / perOf(req))), pageNo: page,
      from, to, by, q, senders, byCaller, staff,
      target: await T.target(),
      canSetTarget: auth.can(req.session.user, 'transfers.target'),
    });
  } catch (err) {
    next(err);
  }
});

// Who the language caller is.
router.post('/target', async (req, res, next) => {
  try {
    const id = Number(req.body.user_id) || 0;
    const ok = id && await db.value(`SELECT 1 FROM users WHERE id = $1 AND (role = 'super_admin' OR is_staff_role(role))`, [id]);
    if (!ok) {
      req.session.flash = { type: 'error', message: 'Choose a caller.' };
      return res.redirect('/transfers');
    }
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('transfer_target_id', to_jsonb($1::int))
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [id]);
    await auth.audit(req, 'transfer_target', `user=${id}`);
    req.session.flash = { type: 'success', message: 'Language caller saved.' };
    res.redirect('/transfers');
  } catch (err) {
    next(err);
  }
});

// A caller sends one customer to the language caller.
router.post('/customer/:id', async (req, res, next) => {
  try {
    const out = await T.transfer({
      customerId: req.params.id, user: req.session.user,
      language: req.body.language, note: req.body.note,
    });
    if (out.ok) {
      await auth.audit(req, 'transfer', `${out.username} → ${out.toName} (from ${out.effectiveOn})`);
      req.session.flash = {
        type: 'success',
        message: `${out.username} sent to ${out.toName}. They will see this customer in their list from ${out.effectiveOn}.`,
      };
      return res.redirect('/calling/my');
    }
    req.session.flash = { type: 'error', message: out.error };
    res.redirect(req.get('referer') || '/calling/my');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
