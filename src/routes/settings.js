'use strict';

const express = require('express');
const auth = require('../auth');
const settings = require('../settings');

const router = express.Router();
const rbac = require('../lib/rbac');

router.use(auth.requirePerm('settings'));

router.get('/', async (req, res, next) => {
  try {
    if (req.query.tab === 'telecmi') return res.redirect('/settings/calling');
    const cfg = await settings.all();
    const levels = await settings.levels();
    // Notifications tab: which key is stored (never the key itself).
    let fcmKey = null;
    if (cfg.fcm_service_account_enc) {
      try {
        const sa = require('../lib/fcm').parseServiceAccount(require('../lib/crypto').decrypt(cfg.fcm_service_account_enc));
        fcmKey = { project: sa.project_id, email: sa.client_email };
      } catch { fcmKey = { broken: true }; }
    }
    delete cfg.fcm_service_account_enc;
    res.render('settings', {
      title: 'Settings',
      page: 'settings',
      cfg,
      levels,
      fcmKey,
      notifyEvents: require('../lib/notify').EVENTS,
      roles: await rbac.roles(),
      modules: rbac.MODULES.map((m) => ({ ...m, rows: rbac.rows(m) })),
      editRole: String(req.query.role || ''),
      // Security tab: "who approves" is the HR role's "Approve logins".
      hrApproves: rbac.has(((await rbac.role('hr')) || {}).permissions || [], 'approvals.decide'),
      encryptionReady: require('../lib/crypto').isConfigured(),
      pushDevices: Number(await require('../db').value('SELECT COUNT(*)::int FROM push_tokens').catch(() => 0)),
      saved: req.query.saved === '1',
      tab: req.query.tab || 'general',
    });
  } catch (err) {
    next(err);
  }
});

router.post('/retention', async (req, res, next) => {
  try {
    const num = (v, fallback, min, max) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(Math.max(n, min), max);
    };

    const cfg = {
      inactive_days: Math.round(num(req.body.inactive_days, 7, 1, 90)),
      new_inactive_days: Math.round(num(req.body.new_inactive_days, 2, 1, 90)),
      recent_inactive_days: Math.round(num(req.body.recent_inactive_days, 14, 1, 180)),
      vip_min_count: Math.round(num(req.body.vip_min_count, 100, 1, 1000)),
      vip_premium_count: Math.round(num(req.body.vip_premium_count, 150, 2, 2000)),
      vip_high_count: Math.round(num(req.body.vip_high_count, 200, 3, 5000)),
    };

    if (!(cfg.vip_high_count > cfg.vip_premium_count && cfg.vip_premium_count > cfg.vip_min_count)) {
      req.session.flash = { type: 'error', message: 'VIP counts must increase: VIP < Premium < High Value.' };
      return res.redirect('/settings?tab=retention');
    }

    await settings.setMany(cfg);
    // naye thresholds se master dobara sync
    const r = await require('../lib/customers').syncCustomers();
    await auth.audit(req, 'settings_retention', JSON.stringify(cfg));
    req.session.flash = {
      type: 'success',
      message: `Retention settings saved — ${r.total} customers re-checked.`,
    };
    res.redirect('/settings?tab=retention');
  } catch (err) {
    next(err);
  }
});

router.post('/general', async (req, res, next) => {
  try {
    const num = (v, fallback, min, max) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(Math.max(n, min), max);
    };

    const cfg = {
      default_language: require('../lib/i18n').isLang(req.body.default_language) ? req.body.default_language : 'en',
      site_name: String(req.body.site_name || 'DP7').trim().slice(0, 40) || 'DP7',
      site_tagline: String(req.body.site_tagline || '').trim().slice(0, 120),
      active_window_days: Math.round(num(req.body.active_window_days, 7, 1, 365)),
      retention_lookback_weeks: Math.round(num(req.body.retention_lookback_weeks, 7, 1, 52)),
      cohort_daily_min: num(req.body.cohort_daily_min, 6, 0.5, 7),
      cohort_byweekly_min: num(req.body.cohort_byweekly_min, 2, 0.5, 7),
      cohort_weekly_min: num(req.body.cohort_weekly_min, 0.75, 0.05, 7),
      delete_pin: String(req.body.delete_pin || '969696').trim().slice(0, 20),
    };

    if (!(cfg.cohort_daily_min > cfg.cohort_byweekly_min && cfg.cohort_byweekly_min > cfg.cohort_weekly_min)) {
      req.session.flash = {
        type: 'error',
        message: 'Cohort limits must decrease: Daily > By Weekly > Weekly.',
      };
      return res.redirect('/settings?tab=cohorts');
    }

    await settings.setMany(cfg);
    await auth.audit(req, 'update_settings', 'general');
    req.session.flash = { type: 'success', message: 'Settings saved.' };
    res.redirect('/settings?tab=general&saved=1');
  } catch (err) {
    next(err);
  }
});

// Login approval: on/off, who approves, how long a request waits.
router.post('/security', async (req, res, next) => {
  try {
    const ttl = Math.round(Number(req.body.approval_ttl_minutes));
    const cfg = {
      require_login_approval: req.body.require_login_approval === '1',
      login_approvers: req.body.login_approvers === 'super_admin' ? 'super_admin' : 'both',
      approval_ttl_minutes: Number.isFinite(ttl) ? Math.min(Math.max(ttl, 1), 60) : 5,
    };
    await settings.setMany(cfg);
    // One source of truth: this switch is the HR role's "Approve logins".
    const hr = await rbac.role('hr');
    if (hr) {
      const perms = (hr.permissions || []).filter((k) => !['approvals', 'approvals.decide'].includes(k));
      if (cfg.login_approvers === 'both') perms.push('approvals', 'approvals.decide');
      await rbac.updateRole('hr', { ...hr, takesCustomers: hr.takes_customers, permissions: perms });
    }
    await auth.audit(req, 'update_settings',
      `security approval=${cfg.require_login_approval} approvers=${cfg.login_approvers} ttl=${cfg.approval_ttl_minutes}`);
    req.session.flash = { type: 'success', message: 'Settings saved.' };
    res.redirect('/settings?tab=security&saved=1');
  } catch (err) {
    next(err);
  }
});

/* ------------------------------ roles and permissions ------------------------------ */
// The Super Admin only: whoever can change roles can give themselves anything.

router.post('/roles', auth.requireSuperAdmin, async (req, res) => {
  try {
    const key = await rbac.createRole({ name: req.body.name, description: req.body.description, copyFrom: req.body.copy_from });
    await auth.audit(req, 'role_create', `${key} from=${req.body.copy_from || '-'}`);
    req.session.flash = { type: 'success', message: 'Role created — now tick what it may do.' };
    res.redirect(`/settings?tab=roles&role=${encodeURIComponent(key)}`);
  } catch (err) {
    req.session.flash = { type: 'error', message: err.message };
    res.redirect('/settings?tab=roles');
  }
});

router.post('/roles/:key', auth.requireSuperAdmin, async (req, res) => {
  const key = String(req.params.key);
  try {
    const before = await rbac.role(key);
    const perms = [].concat(req.body.perm || []);
    await rbac.updateRole(key, {
      name: req.body.name, description: req.body.description,
      permissions: perms, takesCustomers: req.body.takes_customers === '1',
    });
    const after = await rbac.role(key);
    const added = after.permissions.filter((k) => !(before.permissions || []).includes(k));
    const removed = (before.permissions || []).filter((k) => !after.permissions.includes(k));
    await auth.audit(req, 'role_update', `${key} +[${added.join(',')}] -[${removed.join(',')}] customers=${after.takes_customers}`);
    if (key === 'hr') {
      await settings.set('login_approvers', after.permissions.includes('approvals.decide') ? 'both' : 'super_admin');
    }
    // A change of VIP tiers moves VIP customers to whoever now holds them.
    await require('../lib/vip-access').autoAssign().catch(() => null);
    // Everyone holding this role signs in again with the new access.
    if (added.length || removed.length || before.takes_customers !== after.takes_customers) {
      await rbac.signOut(await rbac.holders(key), req.session.user.id);
    }
    req.session.flash = { type: 'success', message: `Role "${after.name}" saved. It applies on everyone's next click.` };
  } catch (err) {
    req.session.flash = { type: 'error', message: err.message };
  }
  res.redirect(`/settings?tab=roles&role=${encodeURIComponent(key)}`);
});

router.post('/roles/:key/delete', auth.requireSuperAdmin, async (req, res) => {
  try {
    await rbac.deleteRole(String(req.params.key));
    await auth.audit(req, 'role_delete', String(req.params.key));
    req.session.flash = { type: 'success', message: 'Role deleted.' };
  } catch (err) {
    req.session.flash = { type: 'error', message: err.message };
  }
  res.redirect('/settings?tab=roles');
});

// Notifications: which events notify, and FCM push (keys stored encrypted).
router.post('/notifications', async (req, res, next) => {
  try {
    const back = '/settings?tab=notifications';
    const s = (v, max = 300) => String(v || '').trim().slice(0, max);
    const { EVENTS } = require('../lib/notify');
    const events = {};
    for (const k of Object.keys(EVENTS)) events[k] = req.body[`event_${k}`] === '1';

    const web = {
      apiKey: s(req.body.fcm_api_key, 120),
      authDomain: s(req.body.fcm_auth_domain, 200),
      projectId: s(req.body.fcm_project_id, 120),
      messagingSenderId: s(req.body.fcm_sender_id, 40),
      appId: s(req.body.fcm_app_id, 120),
    };
    const cfg = {
      notify_events: events,
      push_enabled: req.body.push_enabled === '1',
      fcm_web_config: web,
      fcm_vapid_key: s(req.body.fcm_vapid_key, 200),
    };

    const pasted = String(req.body.fcm_service_account || '').trim();
    if (pasted) {
      const secrets = require('../lib/crypto');
      if (!secrets.isConfigured()) {
        req.session.flash = { type: 'error', message: 'CREDENTIALS_ENCRYPTION_KEY is not set on the server, so the key cannot be stored safely.' };
        return res.redirect(back);
      }
      let sa;
      try {
        sa = require('../lib/fcm').parseServiceAccount(pasted);
      } catch (err) {
        req.session.flash = { type: 'error', message: err.message };
        return res.redirect(back);
      }
      cfg.fcm_service_account_enc = secrets.encrypt(pasted);
      require('../lib/fcm').resetCache();
      if (!web.projectId) web.projectId = sa.project_id;
    } else if (req.body.fcm_remove_key === '1') {
      cfg.fcm_service_account_enc = '';
      require('../lib/fcm').resetCache();
    }

    await settings.setMany(cfg);
    await auth.audit(req, 'update_settings',
      `notifications push=${cfg.push_enabled} events=${Object.entries(events).filter(([, v]) => v).map(([k]) => k).join(',')}`
        + (pasted ? ' key=replaced' : req.body.fcm_remove_key === '1' ? ' key=removed' : ''));
    req.session.flash = { type: 'success', message: 'Settings saved.' };
    res.redirect(`${back}&saved=1`);
  } catch (err) {
    next(err);
  }
});

router.post('/levels', async (req, res, next) => {
  try {
    const names = [].concat(req.body.level_name || []);
    const mins = [].concat(req.body.level_min || []);
    const maxs = [].concat(req.body.level_max || []);
    const ids = [].concat(req.body.level_id || []);

    const list = names.map((name, i) => ({
      id: ids[i] ? Number(ids[i]) : null,
      name,
      min: mins[i],
      max: maxs[i],
    }));

    try {
      await settings.saveLevels(list);
    } catch (e) {
      req.session.flash = { type: 'error', message: e.message };
      return res.redirect('/settings?tab=levels');
    }

    await auth.audit(req, 'update_levels', `${list.length} bands`);
    req.session.flash = { type: 'success', message: 'Level bands saved.' };
    res.redirect('/settings?tab=levels');
  } catch (err) {
    next(err);
  }
});

module.exports = router;


