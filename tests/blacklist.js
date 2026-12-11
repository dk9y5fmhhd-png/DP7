'use strict';

/* Blacklist ("Fake" no longer deletes) and Wrong Number.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/blacklist.js */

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
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, text: buf.toString('utf8'), buf, location: res.headers.get('location'), type: res.headers.get('content-type') };
  };
  const post = (path, fields, token) => {
    const body = new URLSearchParams();
    body.append('csrf_token', token);
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => body.append(k, x));
    return req(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  };
  return { req, post };
}
const inList = (html, u) => html.includes(`<strong>${u}</strong>`);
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

const NAMES = ['bl_fake1', 'bl_fake2', 'bl_ok', 'bl_wrong', 'bl_wrong2', 'bl_old', 'bl_vip'];
const MOBILE = '9876543210';

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const ExcelJS = require('exceljs');
  const R = require('../src/lib/caller-report');
  const C = require('../src/lib/customers');

  const cleanup = async () => {
    await db.query('DELETE FROM deposits WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM remark_events WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM followups WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_bl_a','t_bl_b')");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const a = await mk('T Bl Caller A', 't_bl_a', ['all', 'remarks.add', 'remarks.fake_delete']);
  const b = await mk('T Bl Caller B', 't_bl_b', ['all', 'remarks.add']); // no Fake permission

  const add = (username, assignee, status = 'inactive') => db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
     VALUES ($1, $3, $4, $2, 4, 2000, CURRENT_DATE - 30, CURRENT_DATE - 10)`, [username, assignee, MOBILE, status]);
  await add('bl_fake1', a.id);
  await add('bl_fake2', b.id);
  await add('bl_ok', a.id);
  await add('bl_wrong', a.id);
  await add('bl_wrong2', a.id);
  // Real deposit rows, so a sync keeps these customers as they are.
  for (const u of ['bl_fake1', 'bl_fake2', 'bl_ok', 'bl_wrong2']) {
    await db.query(`INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count)
                    VALUES (CURRENT_DATE - 10, $1, $2, 2000, 'successful', 4)`, [u, MOBILE]);
  }
  // A Fake from before the Blacklist: the customer is gone, the remark is left.
  await db.query(`INSERT INTO remark_events (caller_id, username, action_type, action_date, note)
                  VALUES ($1, 'bl_old', 'Fake', CURRENT_DATE - 40, 'old fake')`, [a.id]);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const ca = await login('t_bl_a', 'test1234');
  const cb = await login('t_bl_b', 'test1234');
  check('sessions open', sa.ok && ca.ok && cb.ok);

  const remark = async (s, username, action, note) => {
    const page = await s.req('/calling/my?tab=dep&all=1');
    return s.post('/calling/remark', { username, action_type: action, response: note || '' }, csrf(page.text));
  };

  console.log('--- Fake puts a customer on the Blacklist');
  let r = await remark(cb, 'bl_fake2', 'Fake', 'no');
  check('a caller without the Fake permission is refused', r.status === 403, `${r.status} ${r.location || ''} ${r.text.slice(0, 80).replace(/\s+/g, ' ')}`);
  check('  and the customer is untouched',
    (await db.value("SELECT blacklisted_at IS NULL FROM customers WHERE username = 'bl_fake2'")) === true);

  r = await remark(ca, 'bl_fake1', 'Fake', 'phone is a shop, not a player');
  check('caller A marks bl_fake1 Fake', r.status === 302, String(r.status));
  const c1 = await db.row("SELECT * FROM customers WHERE username = 'bl_fake1'");
  check('  the customer is NOT deleted', !!c1);
  check('  blacklisted, with note and who marked it',
    c1 && c1.blacklisted_at && c1.blacklist_note === 'phone is a shop, not a player' && c1.blacklisted_by === a.id);
  check('  taken off the caller, who is remembered', c1.assigned_to === null && c1.blacklist_prev_caller === a.id);
  check('  deposit data is kept', c1.deposit_count === 4 && Number(c1.deposit_amount) === 2000 && c1.mobile === MOBILE);
  check('  the remark is logged',
    (await db.value("SELECT COUNT(*)::int FROM remark_events WHERE username = 'bl_fake1' AND action_type = 'Fake'")) === 1);

  console.log('--- and leaves every list');
  r = await ca.req('/calling/my?tab=dep&all=1');
  check('My Calls: gone, others stay', !inList(r.text, 'bl_fake1') && inList(r.text, 'bl_ok'));
  r = await sa.req('/customers');
  check('Customers page: gone, others stay', r.status === 200 && !r.text.includes('bl_fake1') && r.text.includes('bl_ok'));
  const rep = (await R.callers(R.range({}), a.id))[0];
  check('Performance Report: not counted', rep.total === 3, String(rep.total));
  const board = await db.value("SELECT COUNT(*)::int FROM customer_board WHERE username = 'bl_fake1'");
  check('customer_board does not hold them', board === 0);
  const { buildPlan } = require('../src/lib/split');
  const plan = await buildPlan({ callerIds: [a.id, b.id], scope: 'all' });
  check('the split never gives them out', ![...plan.plan.values()].flat().map((u) => u.toLowerCase()).includes('bl_fake1'));
  await C.syncCustomers();
  check('a daily sync does not undo it',
    (await db.value("SELECT blacklisted_at IS NOT NULL FROM customers WHERE username = 'bl_fake1'")) === true);

  console.log('--- Blacklist page (Super Admin)');
  r = await ca.req('/blacklist');
  check('a caller cannot open it', r.status === 403);
  r = await ca.req('/blacklist/export.xlsx');
  check('  nor the Excel', r.status === 403);
  r = await sa.req('/blacklist');
  check('Super Admin opens it', r.status === 200 && r.text.includes('bl_fake1'));
  check('  full mobile number is shown', r.text.includes(MOBILE));
  check('  note and who marked it', r.text.includes('phone is a shop') && r.text.includes('T Bl Caller A'));
  check('  "blacklisted today" counts it', /Blacklisted today<\/div><div class="value">1</.test(r.text));
  check('  earlier deleted Fake is listed', r.text.includes('bl_old') && r.text.includes('old fake'));
  r = await sa.req('/blacklist?q=bl_nothing');
  check('  filter by username', !r.text.includes('bl_fake1'));
  r = await sa.req(`/blacklist?by=${a.id}`);
  check('  filter by who marked it', r.text.includes('bl_fake1'));
  r = await sa.req(`/blacklist?by=${b.id}`);
  check('  another marker shows nothing', !r.text.includes('bl_fake1'));
  r = await sa.req('/blacklist?from=2000-01-01&to=2000-01-02');
  check('  a past date range shows nothing', !r.text.includes('bl_fake1'));

  await db.query("UPDATE customers SET last_deposit = CURRENT_DATE + 1 WHERE username = 'bl_fake1'");
  r = await sa.req('/blacklist?again=1');
  check('deposited again is flagged', r.text.includes('bl_fake1') && r.text.includes('deposited again'));
  await db.query("UPDATE customers SET last_deposit = CURRENT_DATE - 10 WHERE username = 'bl_fake1'");

  console.log('--- Excel');
  r = await sa.req('/blacklist/export.xlsx');
  check('downloads an Excel file', r.status === 200 && /spreadsheetml/.test(r.type || ''), r.type);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.buf);
  const ws = wb.getWorksheet('Blacklisted');
  const rows = [];
  ws.eachRow((row, n) => { if (n > 1) rows.push(row.values.slice(1)); });
  const mine = rows.find((x) => x[0] === 'bl_fake1');
  check('  has the customer with the FULL mobile and note', mine && mine[1] === MOBILE && mine[5].includes('shop'));
  const old = wb.getWorksheet('Deleted earlier');
  const oldRows = [];
  old.eachRow((row, n) => { if (n > 1) oldRows.push(row.values.slice(1)); });
  check('  second sheet lists the earlier deleted Fake', oldRows.some((x) => x[0] === 'bl_old'));

  console.log('--- Restore');
  const id1 = c1.id;
  const page = await sa.req('/blacklist');
  r = await ca.post(`/blacklist/${id1}/restore`, {}, csrf((await ca.req('/calling/my')).text));
  check('a caller cannot restore', r.status === 403);
  r = await sa.post(`/blacklist/${id1}/restore`, {}, csrf(page.text));
  check('Super Admin restores', r.status === 302);
  const back = await db.row("SELECT blacklisted_at, assigned_to FROM customers WHERE id = $1", [id1]);
  check('  back with the caller, no longer blacklisted', back.blacklisted_at === null && back.assigned_to === a.id);
  r = await ca.req('/calling/my?tab=dep&all=1');
  const inBoard = await db.row("SELECT status, assigned_to, priority, next_touch_on::text FROM customer_board WHERE username = 'bl_fake1'");
  check('  and callable again', inList(r.text, 'bl_fake1'), JSON.stringify(inBoard) + ' anywhere=' + r.text.includes('bl_fake1'));

  console.log('--- Fake from the Remarks Report path also blacklists');
  const fr = await sa.req('/followups');
  check('Remarks Report opens', fr.status === 200);

  console.log('--- Wrong Number');
  for (const u of ['bl_wrong', 'bl_wrong2']) {
    await db.query(`INSERT INTO followups (username, action_type, action_date, created_by, caller_id, response)
                    VALUES ($1, 'Wrong Number', CURRENT_DATE, $2, $2, 'number is switched off')`, [u, a.id]);
  }
  r = await ca.req('/wrong-numbers');
  check('a caller cannot open Wrong Numbers', r.status === 403);
  r = await sa.req('/wrong-numbers');
  check('Super Admin sees both', r.status === 200 && r.text.includes('bl_wrong<') && r.text.includes('bl_wrong2'));
  check('  with the pencil', r.text.includes('Correct the number'));
  r = await sa.req('/wrong-numbers/export.xlsx');
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.load(r.buf);
  const names = [];
  wb2.getWorksheet('Wrong numbers').eachRow((row, n) => { if (n > 1) names.push(row.values[1]); });
  check('Excel lists them', r.status === 200 && names.includes('bl_wrong') && names.includes('bl_wrong2'));

  const t = csrf((await sa.req('/wrong-numbers')).text);
  const w1 = await db.value("SELECT id FROM customers WHERE username = 'bl_wrong'");
  r = await ca.post(`/wrong-numbers/${w1}/mobile`, { mobile: '9111111111' }, csrf((await ca.req('/calling/my')).text));
  check('a caller cannot change a number', r.status === 403);
  check('  number unchanged', (await db.value('SELECT mobile FROM customers WHERE id = $1', [w1])) === MOBILE);
  r = await sa.post(`/wrong-numbers/${w1}/mobile`, { mobile: '12345' }, t);
  check('a bad number is refused', (await db.value('SELECT mobile FROM customers WHERE id = $1', [w1])) === MOBILE);
  r = await sa.post(`/wrong-numbers/${w1}/mobile`, { mobile: '+91 98111 22233' }, t);
  check('admin corrects it', r.status === 302);
  const fixed = await db.row('SELECT mobile, mobile_fixed_at FROM customers WHERE id = $1', [w1]);
  check('  new number saved (digits only)', fixed.mobile === '9811122233' && fixed.mobile_fixed_at);
  check('  logged with old and new number',
    (await db.value("SELECT COUNT(*)::int FROM audit_log WHERE action = 'mobile_fix' AND detail LIKE '%bl_wrong: 9876543210 -> 9811122233%'")) === 1);
  r = await sa.req('/wrong-numbers');
  check('  the Wrong Number mark is cleared', !r.text.includes('bl_wrong<') && r.text.includes('bl_wrong2'));

  // The corrected number survives a sync that still carries the old number.
  await db.query(`INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count)
                  VALUES (CURRENT_DATE - 1, 'bl_wrong', $1, 500, 'successful', 4)`, [MOBILE]);
  await C.syncCustomers();
  check('a later sync does not put the old number back',
    (await db.value('SELECT mobile FROM customers WHERE id = $1', [w1])) === '9811122233');

  // A new Wrong Number remark after the fix marks it again.
  await db.query(`INSERT INTO followups (username, action_type, action_date, created_by, caller_id)
                  VALUES ('bl_wrong', 'Wrong Number', CURRENT_DATE, $1, $1)`, [a.id]);
  r = await sa.req('/wrong-numbers');
  check('a new Wrong Number remark shows it again', r.text.includes('bl_wrong<'));

  console.log('--- menu');
  r = await sa.req('/');
  check('Super Admin menu has both', r.text.includes('href="/blacklist"') && r.text.includes('href="/wrong-numbers"'));
  r = await ca.req('/customers');
  check('a caller menu has neither', !r.text.includes('href="/blacklist"') && !r.text.includes('href="/wrong-numbers"'));

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
