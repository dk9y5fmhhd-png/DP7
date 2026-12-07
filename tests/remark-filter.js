'use strict';

/* Remark search on the Customers page.
   Run on a throw-away database:  node tests/remark-filter.js
   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3996';
require('dotenv').config();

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
    return { status: res.status, text: await res.text() };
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
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const RF = require('../src/lib/remark-filter');

  const NAMES = ['rf_a', 'rf_b', 'rf_c', 'rf_d', 'rf_e', 'rf_vip'];
  const cleanup = async () => {
    await db.query('DELETE FROM followups WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM remark_events WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id = 't_rf_caller'");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const caller = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T RF Caller', 't_rf_caller', $1, 'admin', '{customers,mycalls,priority}', FALSE) RETURNING id`, [hash]);
  const add = (u, assignee, cat = 'normal') => db.query(
    `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count)
     VALUES ($1, '9876500000', 'inactive', 'normal', $2, 3)`, [u, assignee])
    .then(() => cat !== 'normal' && db.query('UPDATE customers SET vip_category = $2, deposit_count = 30 WHERE username = $1', [u, cat]));
  for (const u of ['rf_a', 'rf_b', 'rf_c', 'rf_d', 'rf_e']) await add(u, caller.id);
  await add('rf_vip', null, 'vip');

  const remark = (u, type, date) => db.query(
    `INSERT INTO followups (username, action_type, action_date, response, created_by) VALUES ($1, $2, $3::date, '', $4)`,
    [u, type, date, caller.id]);
  // a: Interested then Not Interested (latest = Not Interested)
  await remark('rf_a', 'Interested', '2026-11-01');
  await remark('rf_a', 'Not Interested', '2026-11-10');
  // b: Interested only, on 2026-11-05
  await remark('rf_b', 'Interested', '2026-11-05');
  // c: Will Deposit; d: nothing.  The VIP one has an Interested remark.
  await remark('rf_c', 'Will Deposit', '2026-11-20');
  await remark('rf_vip', 'Interested', '2026-11-05');
  // a deleted-customer style event only in remark_events
  await db.query(`INSERT INTO remark_events (username, action_type, action_date, caller_id) VALUES ('rf_d', 'Interested', '2026-11-30', $1)`, [caller.id]);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  check('Super Admin signs in', sa.ok);
  const has = (html, u) => html.includes('>' + u + '<') || html.includes('/customers/' + u + '"');
  const list = async (s, qs) => (await s.req('/customers?' + qs)).text;
  const names = (html) => NAMES.filter((u) => has(html, u));

  let h = await list(sa, 'remark=Interested&rmode=last');
  check('Latest remark = Interested → rf_b (and the VIP, which the Super Admin sees)', names(h).join() === 'rf_b,rf_vip', names(h).join());
  h = await list(sa, 'remark=Interested&rmode=ever');
  check('Ever Interested → rf_a, rf_b and rf_d (event only); VIP hidden from lists it cannot see',
    ['rf_a', 'rf_b', 'rf_d'].every((u) => has(h, u)) && !has(h, 'rf_c'), names(h).join());
  h = await list(sa, 'remark=Interested&rmode=ever&rfrom=2026-11-04&rto=2026-11-06');
  check('Ever Interested between 4 and 6 Nov → rf_b only (+ the VIP, which the Super Admin sees)',
    has(h, 'rf_b') && !has(h, 'rf_a') && !has(h, 'rf_d'), names(h).join());
  h = await list(sa, 'remark=Not+Interested&rmode=last&rfrom=2026-11-09');
  check('Latest = Not Interested from 9 Nov → rf_a', names(h).join() === 'rf_a', names(h).join());
  h = await list(sa, 'remark=Not+Interested&rmode=last&rfrom=2026-11-11');
  check('Latest = Not Interested from 11 Nov → nobody', names(h).length === 0, names(h).join());
  h = await list(sa, 'remark=__none');
  check('"No remark yet" → rf_e only (a remark kept only as an event still counts)', names(h).join() === 'rf_e', names(h).join());
  h = await list(sa, 'remark=Hacked%27%3B--&rmode=last');
  check('Unknown remark text is ignored, page still opens', names(h).length === 6, names(h).join());
  h = await list(sa, 'rfrom=notadate&remark=Interested');
  check('Bad date ignored', (await sa.req('/customers?rfrom=notadate&remark=Interested')).status === 200);
  check('Pager links keep the remark filter', RF.query(RF.read({ remark: 'Interested', rmode: 'ever', rfrom: '2026-11-01' })) === '&remark=Interested&rmode=ever&rfrom=2026-11-01&rto=');
  check('Filter is on the page', (await list(sa, '')).includes('name="remark"') && (await list(sa, '')).includes('name="rmode"'));

  const cs = await login('t_rf_caller', 'test1234');
  check('Caller signs in', cs.ok);
  h = await list(cs, 'remark=Interested&rmode=ever');
  check('Caller: filter works on own customers', has(h, 'rf_a') && has(h, 'rf_b'), names(h).join());
  check('Caller: VIP customer never shown', !has(h, 'rf_vip'));
  h = await list(sa, 'remark=Interested&rmode=ever');
  check('Super Admin: sees the VIP customer through the filter', has(h, 'rf_vip'));

  console.log('--- the condition itself');
  const p = [];
  check('no remark → no SQL, no params', RF.condition(RF.read({}), p) === '' && p.length === 0);
  check('values travel as parameters, not text', (() => { const q = []; const sql = RF.condition(RF.read({ remark: 'Interested', rfrom: '2026-11-01' }), q); return !sql.includes('Interested') && q.length === 2; })());

  await cleanup();
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('✗ crashed:', e); process.exit(2); });
