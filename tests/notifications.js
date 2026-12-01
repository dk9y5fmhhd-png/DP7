'use strict';

/* Notifications: the 🔔 bell, Settings → Notifications, the three events, and
   FCM push against a simulated Google / FCM server (no real Firebase needed).

   Run: node tests/notifications.js   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin;
   CREDENTIALS_ENCRYPTION_KEY must be set, as for TeleCMI) */

process.env.PORT = process.env.PORT || '3991';
const MOCK = 3615;
process.env.FCM_API_BASE = `http://127.0.0.1:${MOCK}`;
process.env.GOOGLE_TOKEN_URL = `http://127.0.0.1:${MOCK}/token`;
require('dotenv').config();

const http = require('http');
const crypto = require('crypto');
const BASE = `http://127.0.0.1:${process.env.PORT}`;

/* --------------------------- simulated Google + FCM --------------------------- */
const fcm = { sent: [], tokenCalls: 0, assertions: [], fail: false };
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url === '/token') {
      fcm.tokenCalls++;
      fcm.assertions.push(new URLSearchParams(body).get('assertion'));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }));
    }
    const m = req.url.match(/^\/v1\/projects\/([^/]+)\/messages:send$/);
    if (m && req.method === 'POST') {
      const msg = JSON.parse(body).message;
      fcm.sent.push({ project: m[1], auth: req.headers.authorization, msg });
      if (fcm.fail) { res.writeHead(500); return res.end('{}'); }
      if (String(msg.token).startsWith('gone-')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ name: 'projects/x/messages/1' }));
    }
    res.writeHead(404); res.end();
  });
});

/* ----------------------------------- http ----------------------------------- */
function session() {
  const jar = new Map();
  const req = async (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + path, { ...opts, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, text: await res.text(), location: res.headers.get('location'), type: res.headers.get('content-type') };
  };
  const post = (path, fields, token) => {
    const body = new URLSearchParams();
    body.append('csrf_token', token);
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => body.append(k, x));
    return req(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  };
  const json = (path, obj, token) => req(path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': token }, body: JSON.stringify(obj),
  });
  return { req, post, json };
}
const csrf = (html) => (html.match(/name="csrf_token" value="([^"]+)"/) || [])[1];
async function login(id, password) {
  const s = session();
  const page = await s.req('/login');
  const out = await s.post('/login', { login_id: id, password }, csrf(page.text));
  s.location = out.location;
  return s;
}

const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await new Promise((r) => mock.listen(MOCK, '127.0.0.1', r));
  require('../src/server');
  await wait(2500);
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const hash = await bcrypt.hash('test1234', 10);

  const KEYS = ['require_login_approval', 'login_approvers', 'approval_ttl_minutes', 'notify_events', 'push_enabled',
    'fcm_web_config', 'fcm_vapid_key', 'fcm_service_account_enc'];
  const keep = await db.rows('SELECT key, value FROM settings WHERE key = ANY($1)', [KEYS]);
  const cleanup = async () => {
    await db.query("DELETE FROM customers WHERE username LIKE 'ntest\\_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 'ntest\\_%'");
  };
  await cleanup();
  const mk = (login, role, access, approval) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $1, $2, $3, $4, $5) RETURNING id`, [login, hash, role, access, approval]);
  const hrU = await mk('ntest_hr', 'hr', [], false);
  const staffU = await mk('ntest_staff', 'admin', ['mycalls'], true);
  const vipU = await mk('ntest_vip', 'admin', ['mycalls', 'vip_customers'], false);
  await db.query(`INSERT INTO settings (key, value) VALUES ('require_login_approval', 'true'), ('login_approvers', '"both"'),
                  ('approval_ttl_minutes', '5') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await db.query("DELETE FROM settings WHERE key IN ('notify_events', 'push_enabled', 'fcm_web_config', 'fcm_vapid_key', 'fcm_service_account_enc')");
  require('../src/settings').invalidate();
  const notes = (uid, kind) => db.rows('SELECT * FROM notifications WHERE user_id = $1 AND kind = $2 ORDER BY id', [uid, kind]);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const saId = (await db.row('SELECT id FROM users WHERE LOWER(login_id) = LOWER($1)', [process.env.SMOKE_LOGIN || 'admin'])).id;
  await db.query('DELETE FROM notifications WHERE user_id = $1', [saId]);
  await db.query('DELETE FROM push_tokens WHERE user_id = $1', [saId]);
  const hr = await login('ntest_hr', 'test1234');

  console.log('--- the bell');
  let r = await hr.req('/notifications');
  check('HR opens the notifications page', r.status === 200);
  check('  🔔 bell in the top bar on every page', /class="bell" href="\/notifications"/.test((await hr.req('/hr')).text));
  check('  push not on yet: said so plainly', /not switched on yet/.test(r.text));
  check('  the service worker answers without sign-in (off: harmless stub)',
    /javascript/.test((await session().req('/firebase-messaging-sw.js')).type || ''));

  console.log('--- a login waits → approvers are told');
  await login('ntest_staff', 'test1234');
  await wait(400);
  check('HR gets "Login waiting"', (await notes(hrU.id, 'login_approval')).some((n) => /ntest_staff/.test(n.title) && n.link === '/approvals'));
  check('Super Admin gets it too', (await notes(saId, 'login_approval')).length >= 1);
  check('The staff member does not', (await notes(staffU.id, 'login_approval')).length === 0);
  check('HR unread count is 1', JSON.parse((await hr.req('/notifications/unread.json')).text).count === 1);
  check('  and the bell shows it', /data-unread[^>]*>1</.test((await hr.req('/hr')).text));

  console.log('--- opening and reading');
  const first = (await notes(hrU.id, 'login_approval'))[0];
  const hrTok = csrf((await hr.req('/notifications')).text);
  r = await hr.post(`/notifications/${first.id}/open`, {}, hrTok);
  check('Opening goes to Login Approvals and marks it read',
    r.location === '/approvals' && (await db.value('SELECT read_at FROM notifications WHERE id = $1', [first.id])) !== null);
  const saNote = (await notes(saId, 'login_approval'))[0];
  r = await hr.post(`/notifications/${saNote.id}/open`, {}, hrTok);
  check('HR cannot open (or mark) someone else\'s notification',
    r.location === '/notifications' && (await db.value('SELECT read_at FROM notifications WHERE id = $1', [saNote.id])) === null);

  console.log('--- Settings → Notifications and FCM keys');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const saJson = JSON.stringify({
    type: 'service_account', project_id: 'dp7-test', client_email: 'push@dp7-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  r = await sa.req('/settings?tab=notifications');
  check('Settings has a Notifications tab', r.status === 200 && /name="push_enabled"/.test(r.text) && /name="event_login_approval"/.test(r.text));
  const sTok = csrf(r.text);
  const allOn = {
    event_login_approval: '1', event_vip_assigned: '1', event_whatsapp_reply: '1', push_enabled: '1',
    fcm_api_key: 'AIzaTestKey', fcm_auth_domain: 'dp7-test.firebaseapp.com', fcm_project_id: 'dp7-test',
    fcm_sender_id: '123456789', fcm_app_id: '1:123456789:web:abc', fcm_vapid_key: 'BTestVapidKey',
  };
  await sa.post('/settings/notifications', { ...allOn, fcm_service_account: 'not json' }, sTok);
  check('A wrong key is refused', !(await db.value("SELECT value FROM settings WHERE key = 'fcm_service_account_enc'")));
  await sa.post('/settings/notifications', { ...allOn, fcm_service_account: saJson }, sTok);
  const stored = await db.value("SELECT value FROM settings WHERE key = 'fcm_service_account_enc'");
  check('The service-account key is stored encrypted', typeof stored === 'string' && stored.startsWith('v1:') && !stored.includes('PRIVATE KEY'));
  r = await sa.req('/settings?tab=notifications');
  check('  shown only as "Stored" + account, never the key', /push@dp7-test/.test(r.text) && !/PRIVATE KEY/.test(r.text));
  const swJs = (await session().req('/firebase-messaging-sw.js')).text;
  check('Service worker now loads Firebase with the web config', /firebase-messaging-compat/.test(swJs) && /AIzaTestKey/.test(swJs));
  check('Push config is offered to signed-in people', JSON.parse((await hr.req('/notifications/push-config.json')).text).enabled === true);

  console.log('--- push to devices');
  r = await hr.json('/notifications/token', { token: 'hr-device-token-0123456789abcdef' }, hrTok);
  check('HR registers this device', r.status === 200 && (await db.value('SELECT COUNT(*)::int FROM push_tokens WHERE user_id = $1', [hrU.id])) === 1);
  const saTok2 = csrf((await sa.req('/notifications')).text);
  await sa.json('/notifications/token', { token: 'gone-old-phone-0123456789abcdef' }, saTok2);
  check('Junk tokens are refused', (await hr.json('/notifications/token', { token: 'x' }, hrTok)).status === 400);
  await db.query("UPDATE users SET language = 'hi' WHERE id = $1", [hrU.id]);
  fcm.sent = [];
  await login('ntest_staff', 'test1234');
  await wait(1500);
  const hindiPush = fcm.sent.find((s) => s.msg.token === 'hr-device-token-0123456789abcdef');
  check('Push to someone using Hindi is in Hindi', /[\u0900-\u097F]/.test(hindiPush?.msg.notification.title || '')
    && /ntest_staff/.test(hindiPush.msg.notification.title) && /[\u0900-\u097F]/.test(hindiPush.msg.notification.body));
  check('  while the bell still stores the English', (await notes(hrU.id, 'login_approval')).every((n) => n.title.startsWith('Login waiting: ')));
  await db.query("UPDATE users SET language = 'en' WHERE id = $1", [hrU.id]);
  fcm.sent = [];
  await login('ntest_staff', 'test1234');
  await wait(1500);
  const toHr = fcm.sent.find((s) => s.msg.token === 'hr-device-token-0123456789abcdef');
  check('A new waiting login is pushed to HR\'s device', toHr && /ntest_staff/.test(toHr.msg.notification.title) && toHr.msg.data.link === '/approvals');
  check('  to the right Firebase project, with Google sign-in', toHr && toHr.project === 'dp7-test' && toHr.auth === 'Bearer test-access-token');
  const [h64, p64, s64] = String(fcm.assertions[0] || '').split('.');
  const verified = h64 && crypto.createVerify('RSA-SHA256').update(`${h64}.${p64}`).verify(publicKey, Buffer.from(s64.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  const claims = p64 ? JSON.parse(Buffer.from(p64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()) : {};
  check('  Google sign-in is signed with the service-account key', verified && claims.iss === 'push@dp7-test.iam.gserviceaccount.com' && /firebase\.messaging/.test(claims.scope));
  check('A device Google says is gone is removed', (await db.value("SELECT COUNT(*)::int FROM push_tokens WHERE token LIKE 'gone-%'")) === 0);

  fcm.fail = true;
  const stillWaits = await login('ntest_staff', 'test1234');
  await wait(1500); // the notification is sent in the background, after the login answers
  fcm.fail = false;
  check('If FCM is down, the login still works (and the bell still gets it)',
    stillWaits.location === '/login/waiting' && (await notes(hrU.id, 'login_approval')).length >= 3);

  r = await hr.post('/notifications/test', {}, hrTok);
  await wait(300);
  check('"Send me a test" reaches the bell and the device',
    (await notes(hrU.id, 'test')).length === 1 && fcm.sent.some((s) => s.msg.notification.title === 'Test notification'));

  console.log('--- events can be switched off');
  await sa.post('/settings/notifications', { ...allOn, event_login_approval: '' }, sTok);
  const before = (await notes(hrU.id, 'login_approval')).length;
  await login('ntest_staff', 'test1234');
  await wait(400);
  check('Login approval off: nobody is notified', (await notes(hrU.id, 'login_approval')).length === before);
  await sa.post('/settings/notifications', allOn, sTok);

  console.log('--- VIP customers assigned');
  await db.query("INSERT INTO customers (username, status) VALUES ('ntest_c1', 'active'), ('ntest_c2', 'active')");
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username IN ('ntest_c1', 'ntest_c2')");
  await require('../src/lib/vip-access').autoAssign();
  const vn = await notes(vipU.id, 'vip_assigned');
  check('The VIP office member is told how many came in', vn.some((n) => /new VIP Customer customer/.test(n.title) && n.link === '/vip/vip'));

  console.log('--- a customer replies on WhatsApp');
  const cust = await db.row("INSERT INTO customers (username, mobile, status, assigned_to) VALUES ('ntest_wa', '9876500111', 'active', $1) RETURNING id", [staffU.id]);
  const { WhatsappService } = require('../src/wa/service');
  await WhatsappService.prototype.notifyCaller.call({}, cust.id, 'Hello, I want to deposit today');
  const wn = await notes(staffU.id, 'whatsapp_reply');
  check('Their caller is told, with a preview and a link to the chat',
    wn.some((n) => /ntest_wa/.test(n.title) && /deposit today/.test(n.body) && n.link === '/whatsapp/customer/ntest_wa'));
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE id = $1", [cust.id]);
  await WhatsappService.prototype.notifyCaller.call({}, cust.id, 'second');
  check('Not if the caller may no longer see that customer (became VIP)', (await notes(staffU.id, 'whatsapp_reply')).length === wn.length);

  await hr.post('/notifications/read-all', {}, hrTok);
  check('Mark all read', JSON.parse((await hr.req('/notifications/unread.json')).text).count === 0);

  // restore
  await db.query('DELETE FROM settings WHERE key = ANY($1)', [KEYS]);
  for (const k of keep) await db.query('INSERT INTO settings (key, value) VALUES ($1, $2)', [k.key, JSON.stringify(k.value)]);
  await db.query('DELETE FROM notifications WHERE user_id = $1', [saId]);
  await db.query('DELETE FROM push_tokens WHERE user_id = $1', [saId]);
  await cleanup();
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  mock.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('✗ crashed:', e);
  process.exit(2);
});
