'use strict';

/* Server-side paging: My Calls, Call Log, Notifications, New Clients, Assign, Follow-ups Due.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/paging.js */

process.env.PORT = process.env.PORT || '3991';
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
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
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
  const CAD = require('../src/lib/cadence');
  const cleanup = async () => {
    await db.query("DELETE FROM calls WHERE username LIKE 'pg\\_%'");
    await db.query("DELETE FROM customers WHERE username LIKE 'pg\\_%'");
    await db.query("DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE login_id = 't_pg_c')");
    await db.query("DELETE FROM users WHERE login_id = 't_pg_c'");
  };
  await cleanup();
  const hash = await bcrypt.hash('test1234', 10);
  const u = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T Pg', 't_pg_c', $1, 'admin', $2, FALSE) RETURNING id`,
    [hash, ['mycalls', 'calls', 'newclients', 'remarks.add']]);
  // 120 customers for the caller (first deposit today), 120 unassigned
  await db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
     SELECT 'pg_' || g, '9876543210', 'inactive', $1, 3, 100, CURRENT_DATE, CURRENT_DATE FROM generate_series(1,120) g`, [u.id]);
  await db.query(
    `INSERT INTO customers (username, mobile, status, deposit_count, deposit_amount, first_deposit, last_deposit)
     SELECT 'pg_u' || g, '9876543210', 'inactive', 3, 100, CURRENT_DATE, CURRENT_DATE FROM generate_series(1,120) g`);
  await db.query(
    `INSERT INTO calls (customer_id, username, caller_id, called_at, status)
     SELECT c.id, c.username, $1, now() - interval '3 days' - (c.id || ' minutes')::interval, 'completed' FROM customers c WHERE c.username LIKE 'pg\\_%' AND c.assigned_to = $1`, [u.id]).catch(async (e) => console.log('calls seed:', e.message));
  await db.query(
    `INSERT INTO notifications (user_id, kind, title) SELECT $1, 'info', 'n' || g FROM generate_series(1,120) g`, [u.id]).catch((e) => console.log('notif seed:', e.message));
  await CAD.refreshAll();

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sc = await login('t_pg_c', 'test1234');
  check('sessions open', sa.ok && sc.ok);
  const rowsIn = (html, re) => (html.match(re) || []).length;
  const who = /<td class="who">/g;

  // My Calls: full list, 50 per page
  const p1 = await sc.req('/calling/my?tab=dep&all=1');
  const p2 = await sc.req('/calling/my?tab=dep&all=1&page=2');
  const p3 = await sc.req('/calling/my?tab=dep&all=1&page=3');
  const p9 = await sc.req('/calling/my?tab=dep&all=1&page=9');
  check('My Calls page 1 has 50 rows', rowsIn(p1.text, who) === 50, rowsIn(p1.text, who));
  check('My Calls page 2 has 50 rows', rowsIn(p2.text, who) === 50, rowsIn(p2.text, who));
  check('My Calls page 3 has the last 20', rowsIn(p3.text, who) === 20, rowsIn(p3.text, who));
  check('My Calls page past the end shows the last page', rowsIn(p9.text, who) === 20);
  check('My Calls pages do not repeat customers', (() => {
    const names = (h) => [...h.matchAll(/<td class="who">\s*<a[^>]*><strong>([^<]+)/g)].map((m) => m[1]);
    const all = [...names(p1.text), ...names(p2.text), ...names(p3.text)];
    return all.length === 120 && new Set(all).size === 120;
  })());
  check('My Calls pager keeps tab and all', /href="\/calling\/my\?[^"]*tab=dep[^"]*page=2/.test(p1.text) && /all=1/.test(p1.text.match(/href="[^"]*page=2"/)[0]));
  check('My Calls pager text', /Showing 1–50 of 120/.test(p1.text));

  // Today's target still cuts the list (no ?all)
  await db.query("UPDATE users SET dep_target = 30, nodep_target = 30, daily_target = 30 WHERE id = $1", [u.id]);
  await db.query("UPDATE customers SET next_touch_on = CURRENT_DATE - 1 WHERE username LIKE 'pg\\_%'");
  const t1 = await sc.req('/calling/my?tab=dep');
  check('Target of 30 shows 30 rows and no pager', rowsIn(t1.text, who) === 30 && !/class="card-footer pagination"/.test(t1.text), rowsIn(t1.text, who));

  // Call log
  const c1 = await sa.req('/calls?from=2000-01-01&to=2100-01-01&page=1');
  const cn = await db.value('SELECT COUNT(*)::int FROM calls');
  check('Call Log: 100 rows and a pager', rowsIn(c1.text, /<td class="nowrap muted tiny">/g) === 100 && /class="card-footer pagination"/.test(c1.text), cn);

  // Notifications
  const n1 = await sc.req('/notifications');
  const n3 = await sc.req('/notifications?page=3');
  check('Notifications: 50 on page 1', rowsIn(n1.text, /class="notif-item/g) === 50, rowsIn(n1.text, /class="notif-item/g));
  check('Notifications: 20 on page 3', rowsIn(n3.text, /class="notif-item/g) === 20, rowsIn(n3.text, /class="notif-item/g));

  // New clients (admin sees all 240 today)
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const nc = await sa.req(`/new-clients?m=${today.slice(0, 7)}&d=${Number(today.slice(8, 10))}`);
  const nc3 = await sa.req(`/new-clients?m=${today.slice(0, 7)}&d=${Number(today.slice(8, 10))}&page=3`);
  check('New Clients day list: 100 rows on page 1', rowsIn(nc.text, /<td class="who">/g) === 100, rowsIn(nc.text, /<td class="who">/g) + ' ' + nc.status);
  check('New Clients page 3 continues numbering', /<td class="num muted">201<\/td>/.test(nc3.text));

  // Assign queue
  const as = await sa.req('/assign?days=365');
  check('Assign queue: 100 rows on page 1', rowsIn(as.text, /name="username" value=/g) === 100, rowsIn(as.text, /name="username" value=/g) + ' ' + as.status);
  check('Assign pager present', /class="card-footer pagination"/.test(as.text));

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
