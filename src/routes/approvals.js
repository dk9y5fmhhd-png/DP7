'use strict';

// Login Approvals — the approvers (Super Admin, and HR unless Settings →
// Security says "Super Admin only") see who is trying to log in and allow or
// reject with one click. Turning approval off for an account stays with the
// Super Admin.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const D = require('../lib/dates');

const router = express.Router();

router.use(auth.requireApprover);

async function pending() {
  // A request older than the waiting time (Settings → Security) can no longer
  // be used, so it is marked expired before the list and the count are read.
  await db.query(
    `UPDATE login_requests SET status = 'expired', decided_at = NOW()
      WHERE status = 'pending' AND requested_at <= NOW() - make_interval(mins => $1)`,
    [await auth.approvalTtlMinutes()]
  );
  return db.rows(
    `SELECT lr.*,
            FLOOR(EXTRACT(EPOCH FROM (NOW() - lr.requested_at)) / 60)::int AS age_min,
            u.totp_enabled
       FROM login_requests lr
       JOIN users u ON u.id = lr.user_id
      WHERE lr.status = 'pending'
      ORDER BY lr.requested_at ASC`
  );
}

async function recent() {
  return db.rows(
    `SELECT lr.*,
            d.name AS decided_by_name,
            FLOOR(EXTRACT(EPOCH FROM (lr.decided_at - lr.requested_at)))::int AS wait_sec
       FROM login_requests lr
       LEFT JOIN users d ON d.id = lr.decided_by
      WHERE lr.status <> 'pending'
      ORDER BY COALESCE(lr.decided_at, lr.requested_at) DESC
      LIMIT 40`
  );
}

router.get('/', async (req, res, next) => {
  try {
    const rows = await pending();
    const history = await recent();

    const stats = await db.row(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending')::int  AS pending,
         COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
         COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
         COUNT(*) FILTER (WHERE status = 'expired')::int  AS expired
       FROM login_requests`
    );

    const usersOff = await db.rows(
      `SELECT id, name, login_id FROM users
        WHERE require_approval = FALSE AND role <> 'super_admin'
        ORDER BY name`
    );

    res.render('approvals', {
      title: 'Login Approvals',
      page: 'approvals',
      rows, history, stats,
      // Trusted accounts (no approval) are a Super Admin decision.
      usersOff: auth.can(req.session.user, 'approvals.exempt') ? usersOff : null,
      isSuper: auth.can(req.session.user, 'users'),
      ttl: await auth.approvalTtlMinutes(),
      today: D.todayISO(),
    });
  } catch (err) {
    next(err);
  }
});

// JSON — badge ke liye (page har 3 second me poochhta hai)
router.get('/pending.json', async (req, res, next) => {
  try {
    const rows = await pending();
    res.json({ count: rows.length, id: rows[0] ? Number(rows[0].id) : null });
  } catch (err) {
    next(err);
  }
});

// HR and the Super Admin work the same queue. Every decision is one UPDATE
// that only matches a request still pending and still inside its waiting
// time, so when two approvers click at once exactly one wins; the other is
// told who decided.
const requestId = (v) => (/^\d{1,15}$/.test(String(v)) ? String(v) : '0');

async function alreadyDecided(id) {
  const r = await db.row(
    `SELECT lr.status, lr.login_id, to_char(lr.decided_at, 'HH24:MI') AS at, u.name AS by_name
       FROM login_requests lr LEFT JOIN users u ON u.id = lr.decided_by WHERE lr.id = $1`, [id]);
  if (!r) return 'This request no longer exists.';
  if (r.status === 'pending' || r.status === 'expired') return `The login request from ${r.login_id} has expired — they need to log in again.`;
  return `${r.login_id} was already ${r.status} by ${r.by_name || 'someone'} at ${r.at}.`;
}

router.post('/:id/approve', async (req, res, next) => {
  try {
    const id = requestId(req.params.id);
    const out = await db.query(
      `UPDATE login_requests
          SET status = 'approved', decided_at = NOW(), decided_by = $2
        WHERE id = $1 AND status = 'pending' AND requested_at > NOW() - make_interval(mins => $3)
        RETURNING login_id`,
      [id, req.session.user.id, await auth.approvalTtlMinutes()]
    );
    await auth.audit(req, 'login_approve', `request=${id} rows=${out.rowCount}`);
    req.session.flash = {
      type: out.rowCount ? 'success' : 'error',
      message: out.rowCount ? `Login permitted for ${out.rows[0].login_id}.` : await alreadyDecided(id),
    };
    res.redirect('/approvals');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/reject', async (req, res, next) => {
  try {
    const id = requestId(req.params.id);
    // Rejecting stays possible past the waiting time: it only closes the door.
    const out = await db.query(
      `UPDATE login_requests
          SET status = 'rejected', decided_at = NOW(), decided_by = $2, note = $3
        WHERE id = $1 AND status = 'pending'
        RETURNING login_id`,
      [id, req.session.user.id, String(req.body.reason || '').slice(0, 200)]
    );
    await auth.audit(req, 'login_reject', `request=${id} rows=${out.rowCount}`);
    req.session.flash = {
      type: out.rowCount ? 'success' : 'error',
      message: out.rowCount ? `Login rejected for ${out.rows[0].login_id}.` : await alreadyDecided(id),
    };
    res.redirect('/approvals');
  } catch (err) {
    next(err);
  }
});

// "Approve all" approves the requests that were on the approver's screen —
// never one that arrived after the page was loaded.
router.post('/approve-all', async (req, res, next) => {
  try {
    const ids = [].concat(req.body.ids || []).map(requestId).filter((v) => v !== '0');
    if (!ids.length) {
      req.session.flash = { type: 'error', message: 'Nothing to approve — reload the page.' };
      return res.redirect('/approvals');
    }
    const out = await db.query(
      `UPDATE login_requests
          SET status = 'approved', decided_at = NOW(), decided_by = $1
        WHERE id = ANY($2::bigint[]) AND status = 'pending'
          AND requested_at > NOW() - make_interval(mins => $3)`,
      [req.session.user.id, ids, await auth.approvalTtlMinutes()]
    );
    await auth.audit(req, 'login_approve_all', `rows=${out.rowCount} of ${ids.length} shown`);
    const left = ids.length - out.rowCount;
    req.session.flash = {
      type: 'success',
      message: `${out.rowCount} requests approved.`
        + (left ? ` ${left} had already been decided by someone else or had expired.` : ''),
    };
    res.redirect('/approvals');
  } catch (err) {
    next(err);
  }
});

// Kisi user ke liye approval hamesha band (trusted account)
router.post('/user/:id/toggle', auth.requirePerm('approvals.exempt'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const target = await db.row('SELECT id, login_id, role, require_approval FROM users WHERE id = $1', [id]);
    if (!target) {
      req.session.flash = { type: 'error', message: 'User not found.' };
      return res.redirect('/approvals');
    }
    if (target.role === 'super_admin') {
      req.session.flash = { type: 'error', message: 'Approval is always off for the Super Admin.' };
      return res.redirect('/approvals');
    }
    await db.query('UPDATE users SET require_approval = NOT require_approval WHERE id = $1', [id]);
    await auth.audit(req, 'approval_toggle', `${target.login_id} → ${!target.require_approval}`);
    req.session.flash = {
      type: 'success',
      message: target.require_approval
        ? `${target.login_id} can now log in without approval.`
        : `${target.login_id} now needs approval on every login.`,
    };
    res.redirect('/approvals');
  } catch (err) {
    next(err);
  }
});

module.exports = router;

