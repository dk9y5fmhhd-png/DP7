'use strict';

/* My Calls end to end: a client who deposits after the last call/remark leaves the list
   (VIP included), through the real pipeline: deposits -> sync -> cadence -> the My Calls page.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/mycalls-deposit.js */

process.env.PORT = process.env.PORT || '3993';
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
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    return { status: res.status, text: await res.text() };
  };
  const post = (path, fields, token) => {
    const body = new URLSearchParams(); body.append('csrf_token', token);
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
const inList = (html, u) => new RegExp(`<td class="who">\\s*<a[^>]*><strong>${u}</strong>`).test(html);
const results = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : ' — ' + extra}`); };

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const D = require('../src/lib/dates');
  const C = require('../src/lib/customers');
  const cadence = require('../src/lib/cadence');
  const cleanup = async () => {
    await db.query("DELETE FROM followups WHERE username LIKE 'dv_%'");
    await db.query("DELETE FROM deposits WHERE username LIKE 'dv_%'");
    await db.query("DELETE FROM customers WHERE username LIKE 'dv_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 't_dv_%'");
  };
  await cleanup();
  const hash = await bcrypt.hash('test1234', 10);
  const u = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T DV', 't_dv_a', $1, 'admin', $2, FALSE) RETURNING id`, [hash, ['mycalls', 'premium_vip']]);
  const today = D.todayISO();
  let n = 0;
  const dep = (user, ago) => db.query(
    `INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count, txn_id)
     VALUES ($1::date, $2, '9000000000', 500, 'successful', 1, $3)`, [D.addDays(today, -ago), user, `dv${Date.now()}-${n++}`]);
  const remark = (user, ago, nextIn) => db.query(
    "INSERT INTO followups (username, action_type, action_date, follow_up_on, created_by) VALUES ($1,'Interested',$2::date,$3::date,$4)",
    [user, D.addDays(today, -ago), D.addDays(today, nextIn), u.id]);

  // Called 5 days ago, follow-up date = today.
  for (const name of ['dv_vip_dep', 'dv_vip_nodep', 'dv_vip_after', 'dv_norm_dep']) {
    await dep(name, 10); await dep(name, 8);
    await remark(name, 5, 0);
  }
  await dep('dv_vip_dep', 1); await dep('dv_vip_dep', 0);     // VIP deposited again after the call
  await dep('dv_norm_dep', 0);                                 // normal client deposited after the call
  await dep('dv_vip_after', 0); await remark('dv_vip_after', 0, 0); // deposited, THEN the caller added a remark for today
  await C.syncCustomers();
  // Make three of them VIP-tier and give all four to this caller (sync keeps a tier once reached).
  await db.query("UPDATE customers SET vip_category = 'premium_vip' WHERE username IN ('dv_vip_dep','dv_vip_nodep','dv_vip_after')");
  await db.query("UPDATE customers SET assigned_to = $1 WHERE username LIKE 'dv_%'", [u.id]);
  await db.query("UPDATE customers SET status = 'reactivated' WHERE username IN ('dv_vip_dep','dv_vip_after')");
  await cadence.refreshAll();

  const s = await login('t_dv_a', 'test1234');
  check('caller logs in', s.ok);
  const page = await s.req('/calling/my?tab=dep');
  console.log(await db.rows("select username,status,vip_category,last_deposit::text,next_touch_on::text from customers where username like 'dv_%' order by 1"));
  check('VIP who deposited after the last call is NOT in My Calls', !inList(page.text, 'dv_vip_dep'));
  check('normal client who deposited after the last call is NOT in My Calls', !inList(page.text, 'dv_norm_dep'));
  check('VIP with no deposit since the call, follow-up today IS in My Calls', inList(page.text, 'dv_vip_nodep'));
  check('VIP deposited, then a new remark for today IS in My Calls (the caller\'s choice)', inList(page.text, 'dv_vip_after'));

  await cleanup();
  const bad = results.filter((x) => !x).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
