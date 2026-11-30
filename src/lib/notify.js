'use strict';

/* Notifications: the 🔔 bell, plus FCM push when it is switched on.

   notify() writes one bell entry per person, then pushes to every device
   that person allowed. It never throws: a notification problem must not
   break the login, upload or message that caused it.

   Settings → Notifications:
     notify_events      { login_approval, vip_assigned, whatsapp_reply } on/off
     push_enabled       FCM push on/off
     fcm_web_config     the Firebase web app config (public)
     fcm_vapid_key      the web push certificate key (public)
     fcm_service_account_enc   the service-account key, encrypted */

const db = require('../db');
const settings = require('../settings');

const EVENTS = {
  login_approval: { label: 'A login is waiting for approval', to: 'HR and Super Admin (whoever approves)' },
  vip_assigned: { label: 'VIP customers assigned to someone', to: 'the VIP office staff member' },
  whatsapp_reply: { label: 'A customer replied on WhatsApp', to: 'the customer\'s caller' },
};

async function eventOn(kind) {
  const all = await settings.get('notify_events', {}).catch(() => ({}));
  const v = all && typeof all === 'object' ? all[kind] : undefined;
  return v === undefined ? true : v === true || v === 'true';
}

async function pushSetup() {
  const on = await settings.get('push_enabled', false).catch(() => false);
  if (on !== true && on !== 'true') return null;
  const enc = await settings.get('fcm_service_account_enc', '').catch(() => '');
  if (!enc) return null;
  try {
    const secrets = require('./crypto');
    return require('./fcm').parseServiceAccount(secrets.decrypt(enc));
  } catch (err) {
    console.error('[notify] FCM key unusable:', err.message);
    return null;
  }
}

async function push(userIds, msg) {
  const sa = await pushSetup();
  if (!sa) return { sent: 0, gone: 0, failed: 0 };
  const fcm = require('./fcm');
  const tokens = await db.rows('SELECT id, token FROM push_tokens WHERE user_id = ANY($1::int[])', [userIds]);
  const out = { sent: 0, gone: 0, failed: 0 };
  for (const t of tokens) {
    try {
      const r = await fcm.send(sa, t.token, msg);
      if (r === 'gone') {
        await db.query('DELETE FROM push_tokens WHERE id = $1', [t.id]);
        out.gone++;
      } else out.sent++;
    } catch (err) {
      out.failed++;
      console.error('[notify] push failed:', err.message);
    }
  }
  return out;
}

/**
 * @param {Object} n { userIds: number[], kind, title, body, link, force }
 *   force: send even if the event is switched off (used by "Send a test").
 */
async function notify({ userIds, kind, title, body = '', link = '', force = false }) {
  try {
    const ids = [...new Set((userIds || []).map(Number).filter((v) => Number.isInteger(v) && v > 0))];
    if (!ids.length) return { saved: 0 };
    if (!force && !(await eventOn(kind))) return { saved: 0, off: true };
    const t = String(title).slice(0, 140);
    const b = String(body).slice(0, 400);
    const l = String(link || '').startsWith('/') ? String(link).slice(0, 300) : '';
    const saved = await db.query(
      `INSERT INTO notifications (user_id, kind, title, body, link)
       SELECT u, $2, $3, $4, $5 FROM UNNEST($1::int[]) AS u`,
      [ids, kind, t, b, l]
    );
    const pushed = await push(ids, { title: t, body: b, link: l });
    return { saved: saved.rowCount, ...pushed };
  } catch (err) {
    console.error('[notify]', kind, err.message);
    return { saved: 0, error: err.message };
  }
}

/** Everyone who approves logins right now (Super Admins, and HR unless "Super Admin only"). */
async function approverIds() {
  const who = await settings.get('login_approvers', 'both').catch(() => 'both');
  const rows = await db.rows(
    `SELECT id FROM users WHERE role = 'super_admin' ${who === 'super_admin' ? '' : "OR role = 'hr'"}`
  );
  return rows.map((r) => r.id);
}

module.exports = { EVENTS, notify, approverIds, eventOn };
