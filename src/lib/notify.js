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
const i18n = require('./i18n');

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

/**
 * A notification is saved in English and shown in the reader's language.
 * Names are filled in as they are, and a customer's own WhatsApp words are
 * never translated.
 */
function localize({ kind, title, body = '' }, lang) {
  const t = (key, vars) => i18n.t(key, vars, lang);
  let m;
  if (kind === 'login_approval') {
    m = /^Login waiting: ([\s\S]*)$/.exec(title);
    return { title: m ? t('Login waiting: {who}', { who: m[1] }) : title, body: t(body) };
  }
  if (kind === 'whatsapp_reply') {
    m = /^WhatsApp reply from ([\s\S]*)$/.exec(title);
    return {
      title: m ? t('WhatsApp reply from {username}', { username: m[1] }) : title,
      body: body === 'Sent a message.' ? t('Sent a message.') : body,
    };
  }
  if (kind === 'vip_assigned') {
    let head = title;
    if ((m = /^1 new (.+) customer assigned to you$/.exec(title))) {
      head = t('1 new {tier} customer assigned to you', { tier: t(m[1]) });
    } else if ((m = /^(\d+) new (.+) customers assigned to you$/.exec(title))) {
      head = t('{n} new {tier} customers assigned to you', { n: m[1], tier: t(m[2]) });
    }
    m = /^Open (.+) to call them\.$/.exec(body);
    return { title: head, body: m ? t('Open {tier} to call them.', { tier: t(m[1]) }) : body };
  }
  return { title: t(title), body: t(body) };
}

async function push(userIds, msg) {
  const sa = await pushSetup();
  if (!sa) return { sent: 0, gone: 0, failed: 0 };
  const fcm = require('./fcm');
  const tokens = await db.rows(
    `SELECT p.id, p.token, u.language FROM push_tokens p JOIN users u ON u.id = p.user_id
      WHERE p.user_id = ANY($1::int[])`, [userIds]);
  const fallback = await settings.get('default_language', 'en').catch(() => 'en');
  const out = { sent: 0, gone: 0, failed: 0 };
  for (const t of tokens) {
    try {
      const lang = i18n.isLang(t.language) ? t.language : fallback;
      const r = await fcm.send(sa, t.token, { ...localize(msg, lang), link: msg.link });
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
    const pushed = await push(ids, { kind, title: t, body: b, link: l });
    return { saved: saved.rowCount, ...pushed };
  } catch (err) {
    console.error('[notify]', kind, err.message);
    return { saved: 0, error: err.message };
  }
}

/** Everyone whose role may approve logins (the Super Admin always). */
async function approverIds() {
  const rows = await db.rows("SELECT id FROM users WHERE user_has_perm(id, 'approvals.decide')");
  return rows.map((r) => r.id);
}

module.exports = { EVENTS, notify, approverIds, eventOn, localize };
