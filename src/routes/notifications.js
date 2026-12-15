'use strict';

// 🔔 Notifications for every signed-in person: the list, the unread count,
// marking read, and registering this browser / phone for FCM push.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const settings = require('../settings');
const { notify, localize } = require('../lib/notify');

const router = express.Router();
router.use(auth.requireLogin);

const me = (req) => req.session.user.id;
const idOf = (v) => (/^\d{1,15}$/.test(String(v)) ? String(v) : '0');

async function pushConfig() {
  const on = await settings.get('push_enabled', false);
  const web = await settings.get('fcm_web_config', null);
  const vapid = await settings.get('fcm_vapid_key', '');
  const hasKey = Boolean(await settings.get('fcm_service_account_enc', ''));
  const ready = (on === true || on === 'true') && hasKey && web && web.apiKey && web.projectId && web.messagingSenderId && web.appId && vapid;
  return ready ? { enabled: true, firebaseConfig: web, vapidKey: vapid } : { enabled: false };
}

router.get('/', async (req, res, next) => {
  try {
    const total = Number(await db.value('SELECT COUNT(*)::int FROM notifications WHERE user_id = $1', [me(req)]));
    const pg = require('../lib/paging').paginate(req, total, 50);
    const rows = await db.rows(
      `SELECT id, kind, title, body, link, created_at, read_at FROM notifications
        WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${pg.per} OFFSET ${pg.offset}`, [me(req)]);
    const devices = Number(await db.value('SELECT COUNT(*)::int FROM push_tokens WHERE user_id = $1', [me(req)]));
    res.render('notifications', {
      title: 'Notifications', page: null, pg, devices, push: await pushConfig(),
      rows: rows.map((n) => ({ ...n, ...localize(n, res.locals.lang) })),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/unread.json', async (req, res, next) => {
  try {
    const count = Number(await db.value(
      'SELECT COUNT(*)::int FROM notifications WHERE user_id = $1 AND read_at IS NULL', [me(req)]));
    res.set('Cache-Control', 'no-store').json({ count });
  } catch (err) {
    next(err);
  }
});

router.get('/push-config.json', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store').json(await pushConfig());
  } catch (err) {
    next(err);
  }
});

// Open one: mark it read and go where it points (only inside the CRM).
router.post('/:id/open', async (req, res, next) => {
  try {
    const n = await db.row(
      'UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = $1 AND user_id = $2 RETURNING link',
      [idOf(req.params.id), me(req)]);
    res.redirect(n && n.link && n.link.startsWith('/') && !n.link.startsWith('//') ? n.link : '/notifications');
  } catch (err) {
    next(err);
  }
});

router.post('/read-all', async (req, res, next) => {
  try {
    await db.query('UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL', [me(req)]);
    res.redirect('/notifications');
  } catch (err) {
    next(err);
  }
});

// This browser / phone allowed push: keep its FCM token.
router.post('/token', async (req, res, next) => {
  try {
    const token = String(req.body.token || '').trim();
    if (!/^[\w:.-]{20,4096}$/.test(token)) return res.status(400).json({ ok: false });
    await db.query(
      `INSERT INTO push_tokens (user_id, token, user_agent) VALUES ($1, $2, $3)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, user_agent = EXCLUDED.user_agent, last_seen_at = NOW()`,
      [me(req), token, String(req.get('user-agent') || '').slice(0, 200)]);
    await auth.audit(req, 'push_device_add', null);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/devices/remove', async (req, res, next) => {
  try {
    await db.query('DELETE FROM push_tokens WHERE user_id = $1', [me(req)]);
    await auth.audit(req, 'push_device_remove', null);
    req.session.flash = { type: 'success', message: 'Push is off on all your devices.' };
    res.redirect('/notifications');
  } catch (err) {
    next(err);
  }
});

// Anyone can check their own bell / devices.
router.post('/test', async (req, res, next) => {
  try {
    const out = await notify({
      userIds: [me(req)], kind: 'test', force: true,
      title: 'Test notification', body: 'Notifications are working.', link: '/notifications',
    });
    req.session.flash = {
      type: out.saved ? 'success' : 'error',
      message: out.saved
        ? `Test sent — in the bell${out.sent ? `, and pushed to ${out.sent} device(s)` : ''}.`
        : 'The test could not be sent.',
    };
    res.redirect('/notifications');
  } catch (err) {
    next(err);
  }
});

/* Service worker for FCM, served from the site root (a service worker only
   covers the folder it is served from). Firebase's web config is public by
   design. Mounted before sign-in checks: the browser fetches it on its own. */
const sw = express.Router();
sw.get('/firebase-messaging-sw.js', async (req, res, next) => {
  try {
    const cfg = await pushConfig();
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    res.set('Service-Worker-Allowed', '/');
    if (!cfg.enabled) return res.send('// Push notifications are switched off.\n');
    res.send(`importScripts('https://www.gstatic.com/firebasejs/10.12.5/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.5/firebase-messaging-compat.js');
firebase.initializeApp(${JSON.stringify(cfg.firebaseConfig)});
firebase.messaging();
self.addEventListener('notificationclick', function (e) {
  var link = (e.notification && e.notification.data && e.notification.data.FCM_MSG && e.notification.data.FCM_MSG.data && e.notification.data.FCM_MSG.data.link) || '/notifications';
  e.notification.close();
  e.waitUntil(clients.openWindow(link));
});
`);
  } catch (err) {
    next(err);
  }
});

module.exports = { router, sw };
