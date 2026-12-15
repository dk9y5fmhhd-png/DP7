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

  const nums = (h) => [...h.matchAll(/<td class="who">\s*<a[^>]*><strong>([^<]+)/g)].map((m) => m[1]);

  // My Calls: 20 per page by default, 50 / 100 on request, nothing else
  const p1 = await sc.req('/calling/my?tab=dep&all=1');
  const p6 = await sc.req('/calling/my?tab=dep&all=1&page=6');
  const p9 = await sc.req('/calling/my?tab=dep&all=1&page=9');
  const q50 = await sc.req('/calling/my?tab=dep&all=1&per=50&page=3');
  const q100 = await sc.req('/calling/my?tab=dep&all=1&per=100');
  const q7 = await sc.req('/calling/my?tab=dep&all=1&per=7');
  check('My Calls default is 20 rows', rowsIn(p1.text, who) === 20, rowsIn(p1.text, who));
  check('My Calls page 6 has the last 20', rowsIn(p6.text, who) === 20);
  check('My Calls page past the end shows the last page', rowsIn(p9.text, who) === 20);
  check('My Calls per=50: page 3 has 20 (120 rows)', rowsIn(q50.text, who) === 20, rowsIn(q50.text, who));
  check('My Calls per=100: 100 rows', rowsIn(q100.text, who) === 100, rowsIn(q100.text, who));
  check('My Calls per=7 falls back to 20', rowsIn(q7.text, who) === 20);
  const seen = [];
  for (let p = 1; p <= 6; p++) seen.push(...nums((await sc.req('/calling/my?tab=dep&all=1&page=' + p)).text));
  check('My Calls pages do not repeat or miss customers', seen.length === 120 && new Set(seen).size === 120, seen.length);
  check('Pager shows 20 / 50 / 100 and keeps tab+all', /Rows per page/.test(p1.text) && /value="\/calling\/my\?[^"]*per=50/.test(p1.text) && /value="[^"]*all=1[^"]*per=100|value="[^"]*per=100[^"]*all=1/.test(p1.text));
  check('Pager text', /Showing <b>1–20<\/b> of <b>120<\/b>/.test(p1.text));
  check('Page-size links go back to page 1', !/per=50[^"]*page=|page=[^"]*per=50/.test(p1.text.match(/value="[^"]*per=50[^"]*"/)[0]));
  check('Pager does not print every page number', (p1.text.match(/<nav class="pager-nav"[\s\S]*?<\/nav>/)[0].match(/page=\d+/g) || []).length <= 9);
  check('Go-to-page box keeps tab, all and per', /<form class="pager-go"[^>]*>[\s\S]*name="tab" value="dep"[\s\S]*name="all" value="1"[\s\S]*name="page" min="1" max="6"/.test(p1.text));
  check('Go-to-page lands on that page', nums((await sc.req('/calling/my?tab=dep&all=1&page=4')).text)[0] === seen[60]);

  // Today's target still cuts the list (no ?all)
  await db.query("UPDATE users SET dep_target = 30, nodep_target = 30, daily_target = 30 WHERE id = $1", [u.id]);
  await db.query("UPDATE customers SET next_touch_on = CURRENT_DATE - 1 WHERE username LIKE 'pg\\_%'");
  const t1 = await sc.req('/calling/my?tab=dep&per=100');
  const t2 = await sc.req('/calling/my?tab=dep');
  check('Target of 30 shows 30 rows at per=100', rowsIn(t1.text, who) === 30, rowsIn(t1.text, who));
  check('Target of 30 at 20/page: 20 then 10', rowsIn(t2.text, who) === 20 && rowsIn((await sc.req('/calling/my?tab=dep&page=2')).text, who) === 10);

  // Daily target set through the real Users form
  const setTarget = async (nd, d) => {
    const pg = await sa.req('/users');
    const out = await sa.post(`/users/${u.id}/update`, { name: 'T Pg', role: 'admin', nodep_target: nd, dep_target: d, team: 'retention' }, csrf(pg.text));
    await db.query("UPDATE users SET role = 'admin', page_access = $2 WHERE id = $1", [u.id, ['mycalls', 'remarks.add']]);
    return out.status;
  };
  const shownFor = async (extra = '') => { const r = await sc.req('/calling/my?tab=dep' + extra); return { rows: rowsIn(r.text, who), head: (r.text.match(/(\d+) shown \(by today/) || [])[1] }; };
  check('Form saves target 20 and My Calls shows 20', (await setTarget(20, 20)) === 302 && (await db.value('SELECT dep_target FROM users WHERE id = $1', [u.id])) === 20 && (await shownFor('&per=100')).rows === 20);
  check('Target 20 with 50 per page still shows 20', (await shownFor('&per=50')).rows === 20);
  check('Target 500 + 500 saves (used to crash) and shows all', (await setTarget(500, 500)) === 302 && (await db.value('SELECT dep_target FROM users WHERE id = $1', [u.id])) === 500 && (await shownFor('&per=100')).rows === 100);
  check('Target 1000 is cut to 500, not an error', (await setTarget(1000, 1000)) === 302 && (await db.value('SELECT dep_target FROM users WHERE id = $1', [u.id])) === 500);
  check('Target 0 means no limit', (await setTarget(0, 0)) === 302 && (await shownFor('&per=100')).rows === 100);
  await setTarget(30, 30);

  // Call log
  const c1 = await sa.req('/calls?from=2000-01-01&to=2100-01-01');
  const c2 = await sa.req('/calls?from=2000-01-01&to=2100-01-01&per=100');
  check('Call Log: 20 rows by default', rowsIn(c1.text, /<td class="nowrap muted tiny">/g) === 20, rowsIn(c1.text, /<td class="nowrap muted tiny">/g));
  check('Call Log: 100 rows on request', rowsIn(c2.text, /<td class="nowrap muted tiny">/g) === 100);

  // Notifications
  check('Notifications: 20 on page 1', rowsIn((await sc.req('/notifications')).text, /class="notif-item/g) === 20);
  check('Notifications: per=50, page 3 has 20', rowsIn((await sc.req('/notifications?per=50&page=3')).text, /class="notif-item/g) === 20);

  // New clients (admin sees all 240 today)
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const nu = `/new-clients?m=${today.slice(0, 7)}&d=${Number(today.slice(8, 10))}`;
  const nc = await sa.req(nu);
  const nc3 = await sa.req(nu + '&per=50&page=3');
  check('New Clients: 20 rows by default', rowsIn(nc.text, /<td class="who">/g) === 20, rowsIn(nc.text, /<td class="who">/g) + ' ' + nc.status);
  check('New Clients per=50 page 3 numbers from 101', /<td class="num muted">101<\/td>/.test(nc3.text));

  // Assign queue
  const as = await sa.req('/assign?days=365');
  check('Assign queue: 20 rows by default + pager', rowsIn(as.text, /name="username" value=/g) === 20 && /Rows per page/.test(as.text), rowsIn(as.text, /name="username" value=/g));

  // Customers, VIP-free list and the other older pages share the same choice
  const cu = await sa.req('/customers?q=pg_');
  const cu50 = await sa.req('/customers?q=pg_&per=50');
  check('Customers: 20 by default', rowsIn(cu.text, /<td class="who">/g) === 20, rowsIn(cu.text, /<td class="who">/g) + ' ' + cu.status);
  check('Customers: per=50 gives 50', rowsIn(cu50.text, /<td class="who">/g) === 50);
  check('Customers pager keeps the search', /href="[^"]*q=pg_[^"]*page=2/.test(cu.text));
  for (const path of ['/transfers', '/followups', '/wrong-numbers', '/blacklist', '/finance', '/vip', '/office', '/reports', '/reports/level', '/hr']) {
    const r = await sa.req(path);
    check('Opens fine: ' + path, r.status === 200 || r.status === 302 || r.status === 404, r.status);
  }

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
