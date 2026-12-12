'use strict';

/* Withdrawals and Finance: upload (preview, UTR, no double counting), the
   deposit / withdrawal / net figures, and who sees which customers.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/finance.js */

process.env.PORT = process.env.PORT || '3986';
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

const NAMES = ['fn_a1', 'fn_a2', 'fn_b1', 'fn_v1', 'fn_blk'];
const iso = (d) => d.toISOString().slice(0, 10);

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const ExcelJS = require('exceljs');
  const F = require('../src/lib/finance');

  const cleanup = async () => {
    await db.query('DELETE FROM withdrawals');
    await db.query('DELETE FROM withdrawal_staging');
    await db.query('DELETE FROM deposits WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_fn_a','t_fn_b','t_fn_off','t_fn_hr')");
    await db.query("DELETE FROM settings WHERE key = 'finance_start'");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, role, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, $4, $5, FALSE) RETURNING id`, [name, login, hash, role, access]);
  const a = await mk('T Fin Caller A', 't_fn_a', 'admin', ['all']);
  const b = await mk('T Fin Caller B', 't_fn_b', 'admin', ['all']);
  const off = await mk('T Fin Office', 't_fn_off', 'admin', ['all', 'vip_customers', 'finance']);
  await mk('T Fin HR', 't_fn_hr', 'hr', []);

  const add = async (username, assignee, category = 'normal') => {
    await db.query(
      `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
       VALUES ($1, '9876543210', 'inactive', 'normal', $2, 3, 3000, CURRENT_DATE - 60, CURRENT_DATE - 9)`, [username, assignee]);
    if (category !== 'normal') await db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [username, category]);
  };
  await add('fn_a1', a.id);
  await add('fn_a2', a.id);
  await add('fn_b1', b.id);
  await add('fn_v1', off.id, 'vip');
  await add('fn_blk', a.id);
  await db.query("UPDATE customers SET blacklisted_at = NOW() WHERE username = 'fn_blk'");

  // Go-live is 40 days ago; one deposit before it must not count.
  const today = new Date();
  const day = (n) => iso(new Date(today.getTime() - n * 86400000));
  await F.setStart(day(40));
  const dep = (u, daysAgo, amt, cnt = 1) => db.query(
    `INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count) VALUES ($1, $2, '9876543210', $3, 'successful', $4)`,
    [day(daysAgo), u, amt, cnt]);
  await dep('fn_a1', 0, 1000);
  await dep('fn_a1', 0, 500);
  await dep('fn_a1', 35, 777); // an earlier month: counts since go-live, not this month
  await dep('fn_a1', 50, 9999); // before go-live: not counted
  await dep('fn_a2', 0, 2000, 2);
  await dep('fn_b1', 0, 800);
  await dep('fn_v1', 0, 5000);
  await dep('fn_blk', 2, 7777);
  await db.query(`INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count) VALUES ($1, 'fn_a1', '9876543210', 400, 'failed', 1)`, [day(2)]);

  const xlsx = async (rows, header = ['UserName', 'Amount', 'DATE', 'UTR']) => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(header);
    for (const r of rows) ws.addRow(r);
    ws.getColumn(3).numFmt = '"AD"yyyy"年"m"月"d"日"';
    return Buffer.from(await wb.xlsx.writeBuffer());
  };
  const d = (n) => new Date(Date.UTC(...day(n).split('-').map((x, i) => (i === 1 ? Number(x) - 1 : Number(x)))));

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const ca = await login('t_fn_a', 'test1234');
  const cb = await login('t_fn_b', 'test1234');
  const co = await login('t_fn_off', 'test1234');
  const ch = await login('t_fn_hr', 'test1234');
  check('sessions open', sa.ok && ca.ok && cb.ok && co.ok && ch.ok);

  console.log('--- upload (Super Admin only)');
  check('a caller cannot open the upload page', (await ca.req('/withdrawals')).status === 403);
  check('  nor HR', (await ch.req('/withdrawals')).status === 403);
  let page = await sa.req('/withdrawals');
  check('Super Admin opens it', page.status === 200);
  let t = csrf(page.text);

  const file1 = await xlsx([
    ['fn_a1', 300, d(0), '634500000001'],
    ['fn_a2', 100, d(0), '634500000002'],
    ['fn_b1', 50, d(0), '634500000003'],
    ['fn_v1', 700, d(0), '634500000004'],
    ['nobody_x', 60, d(0), '634500000005'], // not a customer
    ['fn_a1', 111, d(0), '634500000001'], // same UTR twice in the file
    ['fn_a1', 22, d(0), ''], // no UTR
  ]);
  let r = await sa.upload('/withdrawals/preview', file1, 'w1.xlsx', t);
  check('preview shows, nothing saved yet', r.status === 200 && r.text.includes('Preview'), `${r.status} ${r.location || ''} ${r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`);
  check('  counts 5 new, 1 repeated UTR, 1 rejected',
    />5<\/div><div class="hint">/.test(r.text) || (r.text.match(/New withdrawals<\/div><div class="value">5</) && r.text.match(/Already saved \(UTR\)<\/div><div class="value">1</) && r.text.match(/Rejected<\/div><div class="value">1</)));
  check('  nothing in the table before Save', Number(await db.value('SELECT COUNT(*)::int FROM withdrawals')) === 0);
  const batch = (r.text.match(/name="batch" value="([a-f0-9]+)"/) || [])[1];
  r = await sa.post('/withdrawals/confirm', { batch }, csrf(r.text));
  check('Save stores them', r.status === 302 && Number(await db.value('SELECT COUNT(*)::int FROM withdrawals')) === 5);
  const w1 = await db.row("SELECT play_date::text AS d, amount::float8 AS a FROM withdrawals WHERE utr = '634500000001'");
  check('  the Excel date was read as a real date', w1 && w1.d === day(0) && w1.a === 300, JSON.stringify(w1));
  check('go-live date is kept as set', (await F.start()) === day(40));

  page = await sa.req('/withdrawals');
  t = csrf(page.text);
  r = await sa.upload('/withdrawals/preview', file1, 'w1.xlsx', t);
  check('the same file again: flagged, nothing new', r.text.includes('uploaded before') && !r.text.includes('Save 5 withdrawals'));

  const file2 = await xlsx([
    ['fn_a1', 300, d(0), '634500000001'], // already saved
    ['fn_a2', 40, d(0), '634500000006'], // new
  ]);
  r = await sa.upload('/withdrawals/preview', file2, 'w2.xlsx', t);
  const batch2 = (r.text.match(/name="batch" value="([a-f0-9]+)"/) || [])[1];
  await sa.post('/withdrawals/confirm', { batch: batch2 }, csrf(r.text));
  check('an overlapping file adds only the new withdrawal', Number(await db.value('SELECT COUNT(*)::int FROM withdrawals')) === 6);
  check('  nothing is counted twice',
    Number(await db.value("SELECT SUM(amount)::float8 FROM withdrawals WHERE LOWER(username) = 'fn_a1'")) === 300);

  const file3 = await xlsx([['fn_a1', 9, d(0), '634500000007', 'CLEAR'], ['fn_a1', 8, d(0), '634500000008', 'FAILED']],
    ['UserName', 'Amount', 'DATE', 'UTR', 'Status']);
  r = await sa.upload('/withdrawals/preview', file3, 'w3.xlsx', t);
  check('a row that is not CLEAR is left out', /New withdrawals<\/div><div class="value">1</.test(r.text));
  await sa.post('/withdrawals/cancel', { batch: (r.text.match(/name="batch" value="([a-f0-9]+)"/) || [])[1] }, csrf(r.text));
  check('Cancel saves nothing', Number(await db.value('SELECT COUNT(*)::int FROM withdrawals')) === 6);
  // a1 total so far: 300 ; a2: 100 + 40

  console.log('--- the figures');
  const m = F.month();
  const A = await F.scope({ id: a.id, perms: [], role: 'admin' });
  void A;
  const sc = await F.scope({ id: a.id, perms: ['finance'], role: 'admin' });
  const tot = await F.totals(sc, day(40), m);
  check('caller A: 2 customers (the blacklisted one is left out)', tot.customers === 3 - 1, String(tot.customers));
  check('  deposits 4277 since go-live (failed and before-go-live ones left out)', tot.dep_amt === 4277, String(tot.dep_amt));
  check('  withdrawals 440, net 3837; this month 3500 / 440 / 3060', tot.wd_amt === 440 && tot.net === 3837 && tot.m_dep === 3500 && tot.m_wd === 440 && tot.m_net === 3060, `${tot.wd_amt}/${tot.net}/${tot.m_dep}/${tot.m_wd}/${tot.m_net}`);
  check('  deposit count 5, withdrawal count 3', tot.dep_cnt === 5 && tot.wd_cnt === 3, `${tot.dep_cnt}/${tot.wd_cnt}`);
  const none = await F.totals(sc, null, m);
  check('without a go-live date all deposits count', none.dep_amt === 4277 + 9999, String(none.dep_amt));

  console.log('--- who sees what');
  r = await ca.req('/finance');
  check('caller A opens Finance', r.status === 200);
  check('  sees own customers', r.text.includes('fn_a1') && r.text.includes('fn_a2'));
  check('  not another caller, not an Office customer, not the blacklisted',
    !r.text.includes('fn_b1') && !r.text.includes('fn_v1') && !r.text.includes('fn_blk'));
  check('  no caller-wise table (own data only)', !r.text.includes('Caller-wise portfolio'));
  check('  no other caller\'s name', !r.text.includes('T Fin Caller B') && !r.text.includes('T Fin Office'));
  r = await ca.req(`/finance?caller=${b.id}`);
  check('  asking for another caller\'s customers shows nothing', !r.text.includes('fn_b1'));
  r = await ca.req('/finance/monthly');
  check('  Monthly Report (month history) is not for callers', r.status === 302 && r.location === '/finance');
  r = await cb.req('/finance');
  check('caller B sees only theirs', r.text.includes('fn_b1') && !r.text.includes('fn_a1'));

  r = await co.req('/finance');
  check('Office person: their VIP customer', r.status === 200 && r.text.includes('fn_v1'));
  check('  and nobody else\'s', !r.text.includes('fn_a1') && !r.text.includes('fn_b1'));
  r = await co.req('/finance/monthly');
  check('  Monthly Report is not for Office staff either', r.status === 302 && r.location === '/finance');

  r = await ch.req('/finance');
  check('HR opens Finance', r.status === 200);
  check('  sees regular customers of every caller', r.text.includes('fn_a1') && r.text.includes('fn_b1'));
  check('  never an Office customer', !r.text.includes('fn_v1'));
  check('  the caller-wise table has the callers, not the Office person', r.text.includes('T Fin Caller A') && !r.text.includes('T Fin Office'));
  const hrTot = await F.totals(await F.scope({ id: 0, perms: ['finance', 'hr_report'], role: 'hr' }), day(40), m);
  check('  HR totals leave the Office customer out', hrTot.dep_amt === 4277 + 800 && hrTot.wd_amt === 440 + 50, `${hrTot.dep_amt}/${hrTot.wd_amt}`);
  r = await ch.req('/finance?group=office');
  check('  HR cannot ask for the Office group', !r.text.includes('fn_v1'));
  r = await ch.req('/finance/monthly');
  check('  Monthly Report is not for HR either', r.status === 302 && r.location === '/finance');

  r = await sa.req('/finance');
  check('Super Admin sees everyone', ['fn_a1', 'fn_b1', 'fn_v1'].every((n) => r.text.includes(n)));
  check('  and the caller-wise table', r.text.includes('Caller-wise portfolio'));
  r = await sa.req('/finance?group=office');
  check('  Office Users group only', r.text.includes('fn_v1') && !r.text.includes('fn_a1'));
  r = await sa.req('/finance?group=regular');
  check('  Regular group only', r.text.includes('fn_a1') && !r.text.includes('fn_v1'));
  r = await sa.req('/finance/monthly');
  check('  Monthly Report opens', r.status === 200 && r.text.includes('Month-to-month'));

  console.log('--- no lifetime deposit figures for callers, Office staff or HR');
  r = await ca.req('/finance');
  check('caller Finance: only this month\'s Total Deposit, Total Withdrawal, Net P&L',
    r.text.includes('Total Deposit') && r.text.includes('Total Withdrawal') && r.text.includes('Net P&amp;L')
    && !r.text.includes('Total Customers') && !r.text.includes('Deposit Count') && !r.text.includes('Withdrawal Count') && !r.text.includes('/finance/monthly'),
    ['Total Deposit', 'Total Withdrawal', 'Net P&amp;L', 'Total Customers', 'Deposit Count', 'Withdrawal Count', '/finance/monthly'].map((k) => `${k}=${r.text.includes(k)}`).join(' '));
  check('  this month ₹3,500 → for A: ₹1,500 + ₹2,000 deposited', r.text.includes('₹3,500') && r.text.includes('₹440'));
  check('  the all-time ₹4,277 / ₹2,277 / ₹3,837 never appear', !/4,277|2,277|3,837/.test(r.text));
  r = await ch.req('/finance');
  check('HR Finance: this month only, no lifetime', r.text.includes('Total Deposit') && !r.text.includes('Total Customers') && !r.text.includes('Deposit Count') && !/4,277|5,077|2,277/.test(r.text));
  check('  HR caller-wise table is month-only', r.text.includes('Caller-wise portfolio') && !r.text.includes('Withdrawal Count'));
  r = await co.req('/finance');
  check('Office Finance: this month only', r.text.includes('Total Deposit') && !r.text.includes('Deposit Count') && !r.text.includes('since '));
  r = await sa.req('/finance');
  check('Super Admin still sees the since-go-live figures too', r.text.includes('Deposit Count') && r.text.includes('Total Customers') && r.text.includes('/finance/monthly'));

  const LIFETIME_HEADERS = /<th[^>]*>\s*(Total|Total Deposited|Lifetime total)\s*<\/th>/;
  r = await ca.req('/customers');
  check('Customers page: no lifetime "Total" column for a caller', r.status === 200 && !LIFETIME_HEADERS.test(r.text));
  r = await sa.req('/customers');
  check('  Super Admin still has it', LIFETIME_HEADERS.test(r.text));
  r = await ca.req('/customers/fn_a1');
  check('Customer page: no lifetime total, no deposit amounts for a caller', r.status === 200 && !r.text.includes('Lifetime total') && !r.text.includes('₹3,000'));
  r = await sa.req('/customers/fn_a1');
  check('  Super Admin still sees the lifetime total', r.text.includes('Lifetime total'));
  r = await co.req('/vip/vip');
  check('VIP page: no lifetime "Total" column for Office staff', r.status === 200 && !LIFETIME_HEADERS.test(r.text) && r.text.includes('fn_v1'));
  r = await co.req('/office');
  check('Office Users page: no lifetime "Total" column', r.status === 200 && !LIFETIME_HEADERS.test(r.text) && r.text.includes('fn_v1'));
  r = await ca.req('/reports/level');
  check('Level Report: no "Total Deposited" for a caller', r.status === 200 && !r.text.includes('Total Deposited'));
  r = await sa.req('/reports/level');
  check('  Super Admin still has it', r.text.includes('Total Deposited'));
  r = await ca.req('/');
  check('Dashboard: no all-time deposit amounts for a caller', r.status === 200 && !/hover a bar to see the amount/.test(r.text));

  const B = require('../src/lib/blacklist');
  const headersOf = async (wb) => { const out = []; wb.worksheets[0].getRow(1).eachCell((c) => out.push(String(c.value))); return out; };
  check('Blacklist Excel for a non-Super Admin has no Deposit amount column', !(await headersOf(await B.blacklistWorkbook({}, { lifetime: false }))).includes('Deposit amount'));
  check('  Super Admin\'s has it', (await headersOf(await B.blacklistWorkbook({}, { lifetime: true }))).includes('Deposit amount'));
  check('Wrong Numbers Excel: same', !(await headersOf(await B.wrongNumbersWorkbook({}, { lifetime: false }))).includes('Deposit amount')
    && (await headersOf(await B.wrongNumbersWorkbook({}, { lifetime: true }))).includes('Deposit amount'));

  console.log('--- calling list shows the figures');
  r = await ca.req('/calling/my?tab=dep&all=1');
  check('My Calls has this month\'s Deposit, Withdrawal and Net columns', r.status === 200 && r.text.includes('Withdrawal (this month)') && r.text.includes('Net P&amp;L (this month)'));
  check('  fn_a1: this month ₹1,500 deposited, ₹300 withdrawn, net ₹1,200', r.text.includes('₹1,500') && r.text.includes('₹300') && r.text.includes('₹1,200'));
  check('  no lifetime figure (₹2,277 since go-live)', !r.text.includes('₹2,277'));
  check('  no one else\'s figures', !r.text.includes('fn_b1'));

  console.log('--- menu');
  r = await ca.req('/customers');
  check('a caller sees Finance in the menu, not Withdrawal Upload', r.text.includes('href="/finance"') && !r.text.includes('href="/withdrawals"'));
  r = await sa.req('/');
  check('Super Admin sees both', r.text.includes('href="/finance"') && r.text.includes('href="/withdrawals"'));

  console.log('--- removing an upload');
  page = await sa.req('/withdrawals');
  const rem = await sa.post(`/withdrawals/${batch2}/remove`, {}, csrf(page.text));
  check('Remove deletes that upload only', rem.status === 302 && Number(await db.value('SELECT COUNT(*)::int FROM withdrawals')) === 5);

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
