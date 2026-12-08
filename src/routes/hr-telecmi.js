'use strict';

// HR's TeleCMI IDs — add, update or remove a caller's TeleCMI agent ID (and
// its password) when calling does not work. Nothing else about a user is
// shown or changed here: no targets, no customers, no roles, no passwords.
//
// HR sees callers only: Office staff (who work the VIP tiers), HR and Super
// Admin accounts are not listed and cannot be changed from this page.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const secrets = require('../lib/crypto');
const telecmi = require('../lib/telecmi');
const H = require('../lib/hr-report');

const router = express.Router();

router.use(auth.requirePerm('hr_telecmi'));

const LIST = `SELECT u.id, u.name, u.login_id, u.telecmi_agent_id,
                     u.telecmi_password_enc IS NOT NULL AS has_telecmi_password
                FROM users u WHERE ${H.CALLERS}`;

const callers = () => db.rows(`${LIST} ORDER BY u.name`);
const callerById = (id) => (/^\d{1,9}$/.test(String(id))
  ? db.row(`${LIST} AND u.id = $1`, [Number(id)]) : Promise.resolve(null));

router.get('/', async (req, res, next) => {
  try {
    const users = await callers();
    res.render('hr_telecmi', {
      title: 'TeleCMI IDs',
      page: 'hr_telecmi',
      users,
      telecmiAccounts: await db.rows('SELECT app_id, label, is_active FROM telecmi_accounts ORDER BY id'),
      encryptionReady: secrets.isConfigured(),
      flash: req.session.flash || null,
    });
    delete req.session.flash;
  } catch (err) {
    next(err);
  }
});

// "Test login": what is typed, else what is saved for that caller.
router.post('/test', async (req, res, next) => {
  try {
    const saved = await callerById(req.body.user_id);
    const full = saved && await db.row('SELECT telecmi_agent_id, telecmi_password_enc FROM users WHERE id = $1', [saved.id]);
    const agentId = String(req.body.telecmi_agent_id || '').trim() || full?.telecmi_agent_id || '';
    let password = String(req.body.telecmi_password || '');
    if (!password && full?.telecmi_password_enc && agentId === full.telecmi_agent_id) {
      password = secrets.decrypt(full.telecmi_password_enc);
    }
    const r = agentId && password
      ? await telecmi.checkLogin(agentId, password)
      : { ok: false, message: 'Enter the agent ID and password to test.' };
    res.json({ ok: r.ok, message: res.locals._tm(r.message) });
  } catch (err) {
    next(err);
  }
});

// Add or update.
router.post('/:id', async (req, res, next) => {
  try {
    const target = await callerById(req.params.id);
    if (!target) {
      req.session.flash = { type: 'error', message: 'User not found.' };
      return res.redirect('/hr/telecmi');
    }
    const agentId = String(req.body.telecmi_agent_id || '').replace(/\s/g, '').slice(0, 40);
    const password = String(req.body.telecmi_password || '').slice(0, 200);
    const error = !agentId ? 'Enter the TeleCMI agent ID (use Remove to clear it).'
      : !telecmi.validAgentId(agentId) ? 'An agent ID looks like 5001_1111112 (digits, then the app ID).'
        : password && !secrets.isConfigured() ? 'CREDENTIALS_ENCRYPTION_KEY is missing or shorter than 32 characters.' : null;
    if (error) {
      req.session.flash = { type: 'error', message: error };
      return res.redirect('/hr/telecmi');
    }
    await telecmi.saveAgent(target.id, agentId, password);
    await auth.audit(req, 'telecmi_agent', `user=${target.id} agent=${agentId} (HR)`);
    req.session.flash = { type: 'success', message: 'TeleCMI ID saved.' };
    res.redirect('/hr/telecmi');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/remove', async (req, res, next) => {
  try {
    const target = await callerById(req.params.id);
    if (!target) {
      req.session.flash = { type: 'error', message: 'User not found.' };
      return res.redirect('/hr/telecmi');
    }
    await telecmi.saveAgent(target.id, '', '');
    await auth.audit(req, 'telecmi_agent', `user=${target.id} agent=none (HR removed)`);
    req.session.flash = { type: 'success', message: 'TeleCMI ID removed.' };
    res.redirect('/hr/telecmi');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
