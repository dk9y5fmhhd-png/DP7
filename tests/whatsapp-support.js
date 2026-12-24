'use strict';

/* WhatsApp Support role: sees every customer's chat and nothing else.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/whatsapp-support.js */

process.env.PORT = process.env.PORT || '3990';
require('dotenv').config();

if (!/\/dp7_(t|e2e|test)[a-z0-9_]*(\?|$)/i.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: point DATABASE_URL at a throwaway test database (dp7_t…).');
  process.exit(2);
}

const BASE = `http://127.0.0.1:${process.env.PORT}`;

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
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  };
  const post = (path, fields, token) => {
    const body = new URLSearchParams();
    body.append('csrf_token', token);
    for (const [k, v] of Object.entries(fields)) for (const one of [].concat(v)) body.append(k, one);
    return req(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  };
  return { req, post };
}
const csrf = (html) => (html.match(/name="csrf_token" value="([^"]+)"/) || [])[1];
async function login(id, password) {
  const s = session();
  const page = await s.req('/login');
  const out = await s.post('/login', { login_id: id, password }, csrf(page.text));
  s.ok = out.status === 302;
  return s;
}

const results = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : ' — ' + extra}`); };

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const cleanup = async () => {
    await db.query("DELETE FROM whatsapp_messages WHERE provider_message_id LIKE 'ws_%'");
    await db.query("DELETE FROM customers WHERE username LIKE 'ws_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 't_ws_%'");
    await db.query("DELETE FROM whatsapp_sessions WHERE label = 'WS test'");
  };
  await cleanup();

  const role = await db.row("SELECT * FROM roles WHERE key = 'whatsapp_support'");
  check('the built-in WhatsApp Support role exists', role && role.built_in && !role.locked);
  check('it holds only the WhatsApp permissions', role && role.permissions.slice().sort().join() === 'whatsapp,whatsapp.all,whatsapp.send');
  check('it does not take customers', role && role.takes_customers === false);

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, rolekey, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, $4, $5, FALSE) RETURNING id`, [name, login, hash, rolekey, access]);
  const a = await mk('T WS A', 't_ws_a', 'admin', ['mycalls', 'whatsapp', 'whatsapp.send']);
  const b = await mk('T WS B', 't_ws_b', 'admin', ['mycalls', 'whatsapp', 'whatsapp.send']);
  const sup = await mk('T WS Support', 't_ws_s', 'whatsapp_support', []);
  const sess = await db.row("INSERT INTO whatsapp_sessions (label, provider, status) VALUES ('WS test', 'cloud', 'connected') RETURNING id");
  await db.query('INSERT INTO whatsapp_session_users (session_id, user_id) VALUES ($1, $2)', [sess.id, sup.id]);
  const addC = (u, owner, vip) => db.row(
    `INSERT INTO customers (username, mobile, status, assigned_to, vip_category) VALUES ($1, '9876543210', 'active', $2, $3) RETURNING id`, [u, owner, vip || 'normal']);
  const ca = await addC('ws_alice', a.id);
  const cb = await addC('ws_bob', b.id);
  const cv = await addC('ws_vip', null, 'vip');
  let n = 0;
  const msg = (c, text) => db.query(
    `INSERT INTO whatsapp_messages (session_id, customer_id, direction, remote_jid, number, conversation_key, body, provider_message_id, delivery_status, message_at)
     VALUES ($1, $2, 'in', $3, $3, $3, $4, $5, 0, NOW())`, [sess.id, c.id, '9199' + (n++) + '00000', text, 'ws_' + n]);
  await msg(ca, 'hello alice'); await msg(cb, 'hello bob'); await msg(cv, 'hello vip');

  const s = await login('t_ws_s', 'test1234');
  const sA = await login('t_ws_a', 'test1234');
  check('the support person logs in', s.ok && sA.ok);

  const land = await s.req('/');
  check('they land on the WhatsApp page', land.status === 302 && /\/whatsapp/.test(land.location || ''), land.location);
  const inbox = await s.req('/whatsapp');
  check('the inbox opens', inbox.status === 200);
  check('they see Caller A\'s chat and Caller B\'s chat', /ws_alice/.test(inbox.text) && /ws_bob/.test(inbox.text));
  check('a VIP-tier customer\'s chat stays hidden (no VIP access)', !/ws_vip/.test(inbox.text));
  check('an ordinary caller still sees only their own', /ws_alice/.test((await sA.req('/whatsapp')).text) && !/ws_bob/.test((await sA.req('/whatsapp')).text));

  const items = [...inbox.text.matchAll(/<a class="nav-item[^"]*" href="([^"]+)"/g)].map((m) => m[1]).sort();
  check('the left menu has only WhatsApp (and Security)', items.join() === '/security,/whatsapp', items.join());
  check('no tab bar', !/<nav class="tabs"/.test(inbox.text));
  check('no Call or WhatsApp buttons anywhere on the page', !/data-dial=/.test(inbox.text));

  for (const path of ['/customers', '/calling', '/calling/my', '/calls', '/finance', '/settings', '/users', '/office', '/whatsapp/numbers', '/whatsapp/report']) {
    const r = await s.req(path);
    check(`${path} is refused`, r.status !== 200, r.status);
  }

  const chat = await s.req('/whatsapp/customer/ws_bob');
  check('they can open another caller\'s chat', chat.status === 200 && /hello bob/.test(chat.text), chat.status);
  const dlg = await s.req('/whatsapp/customer/ws_bob/dialog');
  check('and the reply box opens', dlg.status === 200, dlg.status);
  const vipChat = await s.req('/whatsapp/customer/ws_vip');
  check('a VIP-tier customer\'s chat is refused', vipChat.status !== 200, vipChat.status);

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
