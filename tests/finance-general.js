'use strict';

/* Finance: General report of one customer (all time, Super Admin only).

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/finance-general.js */

process.env.PORT = process.env.PORT || '3987';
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
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => body.append(k, x));
    return req(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  };
  const upload = (path, buffer, name, token) => {
    const form = new FormData();
    form.append('csrf_token', token);
    form.append('file', new Blob([buffer]), name);
    return req(path, { method: 'POST', body: form });
  };
  return { req, post, upload };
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

const iso = (d) => d.toISOString().slice(0, 10);

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const F = require('../src/lib/finance');

  const cleanup = async () => {
    await db.query("DELETE FROM withdrawals WHERE username LIKE 'fg\\_%'");
    await db.query("DELETE FROM deposits WHERE username LIKE 'fg\\_%'");
    await db.query("DELETE FROM customers WHERE username LIKE 'fg\\_%'");
    await db.query("DELETE FROM users WHERE login_id = 't_fg_caller'");
    await db.query("DELETE FROM settings WHERE key = 'finance_start'");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const caller = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T FG Caller', 't_fg_caller', $1, 'admin', $2, FALSE) RETURNING id`, [hash, ['all']]);
  for (const u of ['fg_Empty', 'fg_xSaurabh2', 'fg_a_fg_s']) {
    await db.query(`INSERT INTO customers (username, mobile, status) VALUES ($1, '9876543299', 'no_deposit')`, [u]);
  }
  await db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
     VALUES ('fg_Saurabh', '9876543210', 'active', $1, 3, 100, CURRENT_DATE - 200, CURRENT_DATE)`, [caller.id]);

  const day = (n) => iso(new Date(Date.now() - n * 86400000));
  await F.setStart(day(40)); // go-live: money before this date is NOT in the normal Finance figures
  const dep = (u, n, amt, status = 'successful', cnt = 1) => db.query(
    `INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count) VALUES ($1,$2,'9876543210',$3,$4,$5)`, [day(n), u, amt, status, cnt]);
  const wd = (u, n, amt, status = 'successful') => db.query(
    `INSERT INTO withdrawals (play_date, username, amount, status) VALUES ($1,$2,$3,$4)`, [day(n), u, amt, status]);
  await dep('fg_Saurabh', 200, 1000);          // long before go-live
  await dep('fg_Saurabh', 100, 2000, 'successful', 2);
  await dep('fg_Saurabh', 5, 500);
  await dep('fg_Saurabh', 3, 9999, 'failed');  // never counted
  await wd('fg_Saurabh', 30, 700);
  await wd('fg_Saurabh', 2, 300);
  await wd('fg_Saurabh', 2, 5555, 'failed');   // never counted
  await dep('fg_other', 10, 123); await wd('fg_other', 10, 45);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sc = await login('t_fg_caller', 'test1234');
  check('sessions open', sa.ok && sc.ok);

  const g = await F.general('FG_SAURABH');
  check('Totals ignore the go-live date: deposits 3,500 in 4 txns', g && g.dep.amt === 3500 && g.dep.cnt === 4, JSON.stringify(g && g.dep));
  check('Withdrawals 1,000 in 2; net 2,500', g.wd.amt === 1000 && g.wd.cnt === 2 && g.net === 2500, JSON.stringify(g.wd));
  check('Failed deposits and withdrawals are not counted', g.dep.amt === 3500 && g.wd.amt === 1000);
  check('First deposit date is the real first one', g.dep.first === day(200), g.dep.first);
  check("Another customer's money is not mixed in", !(await F.general('fg_nobody')) && (await F.general('fg_other')).dep.amt === 123);
  check('Months add up to the totals', g.months.reduce((a, m) => a + m.dep, 0) === 3500 && g.months.reduce((a, m) => a + m.wd, 0) === 1000 && g.months.length >= 3);
  check('A customer with money but no customer record still opens', (await F.general('fg_other')).customer === null);

  const board = await F.customers(await F.scope({ id: 0, perms: ['*'] }, ''), await F.start(), F.month(), { q: 'fg_saurabh' });
  const row = board.rows.find((x) => x.username === 'fg_Saurabh');
  check('The normal Finance list still counts only since go-live (deposits 500, withdrawals 1,000)', row && row.dep_amt === 500 && row.wd_amt === 1000, JSON.stringify(row && { d: row.dep_amt, w: row.wd_amt }));

  let r = await sa.req('/finance/customer?u=fg_saurabh');
  check('Super Admin opens the General report', r.status === 200 && /General report/.test(r.text) && r.text.includes('₹3,500') && r.text.includes('₹1,000') && r.text.includes('₹2,500'), r.status);
  check('It shows the first deposit date', r.text.includes(day(200)));
  check('A username in other letter case works', (await sa.req('/finance/customer?u=FG_SAURABH')).status === 200);
  r = await sa.req('/finance/customer?u=fg_nobody');
  check('Unknown username goes back to Finance', r.status === 302 && r.location === '/finance');
  r = await sa.req('/finance/customer');
  check('No username goes back to Finance', r.status === 302);
  r = await sa.req('/finance');
  check('Finance page has the search box for the Super Admin', /action="\/finance\/customer"/.test(r.text));

  r = await sc.req('/finance/customer?u=fg_saurabh');
  check('A normal user is sent back to Finance', r.status === 302 && r.location === '/finance' && !/₹3,500/.test(r.text));
  r = await sc.req('/finance');
  check('A normal user has no search box', !/action="\/finance\/customer"/.test(r.text));

  const sug = async (c, q) => { const x = await c.req('/finance/customer/suggest?q=' + encodeURIComponent(q)); return { status: x.status, list: x.status === 200 ? JSON.parse(x.text) : null }; };
  let sg = await sug(sa, 'saur');
  check('Suggestions come from the database (matches anywhere in the name)', sg.status === 200 && sg.list.length === 2 && sg.list.includes('fg_Saurabh') && sg.list.includes('fg_xSaurabh2'), JSON.stringify(sg.list));
  sg = await sug(sa, 'fg_s');
  check('Names that start with the search come before names that only contain it', sg.list.join() === 'fg_Saurabh,fg_a_fg_s', JSON.stringify(sg.list));
  sg = await sug(sa, '%');
  check('A % in the search is not a wildcard', sg.list.length === 0, JSON.stringify(sg.list));
  check('Empty search gives an empty list', (await sug(sa, '')).list.length === 0);
  sg = await sug(sc, 'saur');
  check('A normal user gets nothing from the suggestions', sg.status === 403 && !sg.list);
  r = await sa.req('/finance/customer?u=fg_Empty');
  check('A customer with no money opens with a clear "all zero" notice', r.status === 200 && /every total is zero/.test(r.text));
  r = await sa.req('/finance/customer?u=fg_saurabh');
  check('The report page has the customer search box', /data-picker/.test(r.text) && /id="fgNames"/.test(r.text));
  check('A customer with money shows no zero notice', !/every total is zero/.test(r.text));

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
