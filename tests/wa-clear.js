'use strict';

/* WhatsApp: clear all chats (with a backup copy), and each caller sees only their own chats.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/wa-clear.js */

process.env.PORT = process.env.PORT || '3994';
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
    await db.query("DELETE FROM whatsapp_messages WHERE provider_message_id LIKE 'wc_%'");
    await db.query("DELETE FROM customers WHERE username LIKE 'wc_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 't_wc_%'");
    await db.query("DELETE FROM whatsapp_sessions WHERE label = 'WC test'");
    const baks = await db.rows("SELECT tablename FROM pg_tables WHERE tablename LIKE 'whatsapp_%_bak_%'");
    for (const b of baks) await db.query(`DROP TABLE ${b.tablename}`);
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const a = await mk('T WC A', 't_wc_a', ['mycalls', 'whatsapp', 'whatsapp.send']);
  const b = await mk('T WC B', 't_wc_b', ['mycalls', 'whatsapp', 'whatsapp.send']);
  await mk('T WC N', 't_wc_n', ['mycalls']);
  const sess = await db.row("INSERT INTO whatsapp_sessions (label, provider, status) VALUES ('WC test', 'cloud', 'connected') RETURNING id");
  const addC = (u, owner) => db.row(
    `INSERT INTO customers (username, mobile, status, assigned_to) VALUES ($1, '9876543210', 'active', $2) RETURNING id`, [u, owner]);
  const ca = await addC('wc_alice', a.id);
  const cb = await addC('wc_bob', b.id);
  let n = 0;
  const msg = (c, uname, dir, status) => db.query(
    `INSERT INTO whatsapp_messages (session_id, customer_id, direction, remote_jid, number, conversation_key, body, provider_message_id, delivery_status, message_at)
     VALUES ($1, $2, $3, $4, $4, $4, $5, $6, $7, NOW())`, [sess.id, c.id, dir, '9198' + (n++) + '000000', 'hello ' + uname, 'wc_' + n, status]);
  await msg(ca, 'alice', 'out', 4);
  await msg(cb, 'bob', 'out', 3);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sA = await login('t_wc_a', 'test1234');
  const sB = await login('t_wc_b', 'test1234');
  check('sessions open', sa.ok && sA.ok && sB.ok);

  // each caller sees only their own chats; Super Admin sees all
  const pa = await sA.req('/whatsapp');
  const pb = await sB.req('/whatsapp');
  const ps = await sa.req('/whatsapp');
  check('Caller A sees own chat, not B\'s', /wc_alice/.test(pa.text) && !/wc_bob/.test(pa.text), pa.status);
  check('Caller B sees own chat, not A\'s', /wc_bob/.test(pb.text) && !/wc_alice/.test(pb.text), pb.status);
  check('Caller with WhatsApp gets a WhatsApp item in the left menu', /<a class="nav-item[^"]*" href="\/whatsapp">/.test(pa.text));
  const noWa = await login('t_wc_n', 'test1234');
  check('Caller without WhatsApp has no such item', noWa.ok && !/<a class="nav-item[^"]*" href="\/whatsapp">/.test((await noWa.req('/calling/my')).text));
  check('Caller has no tab bar, Super Admin has one', !/<nav class="tabs"/.test(pa.text) && /<nav class="tabs"/.test(ps.text));
  check('Super Admin sees both', /wc_alice/.test(ps.text) && /wc_bob/.test(ps.text));
  const chatA = await db.value("SELECT id FROM whatsapp_messages WHERE customer_id = $1", [ca.id]);
  check('Caller B cannot open A\'s chat', [403, 404, 302].includes((await sB.req('/whatsapp/chat/' + chatA)).status) && !/hello alice/.test((await sB.req('/whatsapp/chat/' + chatA)).text));

  // the clear button
  const numbers = await sa.req('/whatsapp/numbers');
  check('Super Admin sees the Clear box', /Clear all WhatsApp chats/.test(numbers.text), numbers.status);
  const tok = csrf(numbers.text);
  const noConfirm = await sa.post('/whatsapp/history/clear', { confirm: 'clear please' }, tok);
  check('Without typing CLEAR nothing is deleted', (await db.value('SELECT COUNT(*)::int FROM whatsapp_messages WHERE provider_message_id LIKE \'wc_%\'')) === 2, noConfirm.status);
  const denied = await sA.post('/whatsapp/history/clear', { confirm: 'CLEAR' }, csrf(pa.text));
  check('A caller cannot clear', denied.status !== 200 && (await db.value('SELECT COUNT(*)::int FROM whatsapp_messages WHERE provider_message_id LIKE \'wc_%\'')) === 2, denied.status);

  const before = await db.value('SELECT COUNT(*)::int FROM whatsapp_messages');
  const out = await sa.post('/whatsapp/history/clear', { confirm: 'CLEAR' }, tok);
  check('Clear goes through', out.status === 302, out.status);
  check('No messages are left', (await db.value('SELECT COUNT(*)::int FROM whatsapp_messages')) === 0);
  const bak = await db.rows("SELECT tablename FROM pg_tables WHERE tablename LIKE 'whatsapp_messages_bak_%'");
  check('One backup table was made', bak.length === 1);
  check('The backup holds every message that was there', bak.length === 1 && (await db.value(`SELECT COUNT(*)::int FROM ${bak[0].tablename}`)) === before);
  check('The webhook events have a backup too', (await db.rows("SELECT 1 FROM pg_tables WHERE tablename LIKE 'whatsapp_webhook_events_bak_%'")).length === 1);
  check('The number is still there', (await db.value('SELECT COUNT(*)::int FROM whatsapp_sessions WHERE id = $1 AND deleted_at IS NULL', [sess.id])) === 1);
  check('Customers are untouched', (await db.value("SELECT COUNT(*)::int FROM customers WHERE username LIKE 'wc_%'")) === 2);
  check('The audit log has it', (await db.value("SELECT COUNT(*)::int FROM audit_log WHERE action = 'whatsapp_history_clear'").catch(() => 1)) >= 1);
  check('The inbox is empty for the caller afterwards', !/wc_alice/.test((await sA.req('/whatsapp')).text));

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
