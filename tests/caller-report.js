'use strict';

/* Performance Report, and Reactivated customers left out of calling.

   1. Each caller sees only their own report; the Super Admin sees everyone;
      people without the page are refused. Numbers: customers by status,
      Active %, calls, connected, customers handled, remarks.
   2. A regular Reactivated customer is not shown in My Calls, in a caller's
      Calling List or in Follow-ups Due, and is not given out by the split.
      VIP-tier customers are not touched by that rule.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/caller-report.js */

process.env.PORT = process.env.PORT || '3992';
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

const NAMES = ['cr_act1', 'cr_act2', 'cr_react', 'cr_inact', 'cr_new', 'cr_nodep', 'cr_b_inact',
  'cr_free_react', 'cr_free_inact', 'cr_prem_react', 'cr_due_react', 'cr_due_inact'];

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const R = require('../src/lib/caller-report');
  const C = require('../src/lib/customers');

  const cleanup = async () => {
    await db.query('DELETE FROM calls WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM remark_events WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM followups WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_cr_a','t_cr_b','t_cr_none')");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const a = await mk('T Caller A', 't_cr_a', ['all']);
  const b = await mk('T Caller B', 't_cr_b', ['all']);
  const none = await mk('T No Report', 't_cr_none', ['customers']);

  const add = (username, assignee, status, category = 'normal', deposits = 3) => db.query(
    `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count, last_deposit)
     VALUES ($1, '9876543210', $2, 'normal', $3, $4, CURRENT_DATE - 2)`,
    [username, status, assignee, deposits]
  ).then(() => category !== 'normal'
    && db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [username, category]));

  await add('cr_act1', a.id, 'active');
  await add('cr_act2', a.id, 'active');
  await add('cr_react', a.id, 'reactivated');
  await add('cr_inact', a.id, 'inactive');
  await add('cr_new', a.id, 'new', 'normal', 1);
  await add('cr_nodep', a.id, 'no_deposit', 'normal', 0);
  await add('cr_b_inact', b.id, 'inactive');
  await add('cr_free_react', null, 'reactivated');
  await add('cr_free_inact', null, 'inactive');
  await add('cr_prem_react', null, 'reactivated', 'premium_vip', 60);
  await add('cr_due_react', a.id, 'reactivated');
  await add('cr_due_inact', a.id, 'inactive');

  // A's work: three calls (two to one customer, one connected by talk time), two remarks.
  await db.query(
    `INSERT INTO calls (username, caller_id, status, duration_sec) VALUES
       ('cr_act1', $1, 'answered', 30), ('cr_act1', $1, 'initiated', 0), ('cr_inact', $1, 'initiated', 12)`, [a.id]);
  await db.query(
    `INSERT INTO remark_events (caller_id, username, action_type) VALUES
       ($1, 'cr_act1', 'Interested'), ($1, 'cr_new', 'No Answer')`, [a.id]);
  await db.query(
    `INSERT INTO calls (username, caller_id, status, duration_sec) VALUES ('cr_b_inact', $1, 'initiated', 0)`, [b.id]);

  console.log('--- report numbers');
  const range = R.range({});
  const mine = (await R.callers(range, a.id))[0];
  check('one row for one caller', (await R.callers(range, a.id)).length === 1);
  check('total = every assigned customer', mine.total === 8, String(mine.total));
  check('Active 2, Reactivated 2, Inactive 2, New 1, No deposit 1',
    mine.active === 2 && mine.reactivated === 2 && mine.inactive === 2 && mine.new === 1 && mine.no_deposit === 1,
    `${mine.active}/${mine.reactivated}/${mine.inactive}/${mine.new}/${mine.no_deposit}`);
  check('Active % = (Active + Reactivated) / Total = 50', mine.active_pct === 50, String(mine.active_pct));
  // Connected = answered, or any talk time.
  check('calls 3, connected 2', mine.calls === 3 && mine.connected === 2, `${mine.calls}/${mine.connected}`);
  check('customers handled = 3 different customers', mine.handled === 3, String(mine.handled));
  check('remarks 2, Interested 1, No answer 1', mine.remarks === 2 && mine.interested === 1 && mine.no_answer === 1);
  const yest = await R.callers({ from: '2000-01-01', to: '2000-01-02' }, a.id);
  check('work counts follow the date range', yest[0].calls === 0 && yest[0].remarks === 0 && yest[0].total === 8);
  const all = await R.callers(range, null);
  check('all callers: A and B both listed', ['T Caller A', 'T Caller B'].every((n) => all.some((r) => r.name === n)));
  check('totals add up', R.totals(all).total >= 9);
  check('Active % is 0 with no customers', R.pct(0, 0) === 0);

  console.log('--- who sees what');
  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  let r = await sa.req('/performance');
  check('Super Admin opens it and sees both callers', r.status === 200 && r.text.includes('T Caller A') && r.text.includes('T Caller B'));
  const as = await login('t_cr_a', 'test1234');
  check('caller A signs in', as.ok);
  r = await as.req('/performance');
  check('caller A opens it', r.status === 200);
  check('  sees own name only', r.text.includes('T Caller A') && !r.text.includes('T Caller B'));
  check('  no mobile numbers or customer names', !r.text.includes('9876543210') && !r.text.includes('cr_act1'));
  r = await as.req('/performance?from=2000-01-01&to=2000-01-02');
  check('  a date range works', r.status === 200);
  r = await as.req('/customers');
  check('  menu shows Performance Report', r.text.includes('href="/performance"'));
  const ns = await login('t_cr_none', 'test1234');
  r = await ns.req('/performance');
  check('someone without the page is refused', r.status === 403);
  r = await (await session()).req('/performance');
  check('not signed in: sent to login', r.status === 302 && /login/.test(r.location || ''));

  console.log('--- Reactivated customers are not called');
  r = await as.req('/calling/my?tab=dep&all=1');
  check('My Calls opens', r.status === 200);
  check('  shows an Active and an Inactive customer', r.text.includes('cr_act1') && r.text.includes('cr_inact'));
  check('  does not show a Reactivated customer', !r.text.includes('cr_react') && !r.text.includes('cr_due_react'));
  const bucket = (await db.value("SELECT priority FROM customer_board WHERE username = 'cr_react'"));
  r = await as.req(`/calling?p=${bucket}`);
  check(`Calling List (${bucket}) for the caller leaves Reactivated out`, r.status === 200 && !r.text.includes('cr_react'));
  r = await sa.req(`/calling?p=${bucket}`);
  check('  Super Admin still sees it', r.text.includes('cr_react'));

  await db.query(
    `INSERT INTO followups (username, action_type, action_date, created_by, caller_id, follow_up_on)
     VALUES ('cr_due_react', 'No Answer', CURRENT_DATE - 3, $1, $1, CURRENT_DATE - 1),
            ('cr_due_inact', 'No Answer', CURRENT_DATE - 3, $1, $1, CURRENT_DATE - 1)`, [a.id]);
  r = await sa.req('/calling/due');
  check('Follow-ups Due lists an overdue Inactive customer', r.text.includes('cr_due_inact'));
  check('  but not an overdue Reactivated one', !r.text.includes('cr_due_react'));

  const { buildPlan } = require('../src/lib/split');
  const plan = await buildPlan({ callerIds: [a.id, b.id], scope: 'unassigned' });
  const given = [...plan.plan.values()].flat().map((u) => u.toLowerCase());
  check('split gives out the Inactive customer', given.includes('cr_free_inact'));
  check('  and not the Reactivated one', !given.includes('cr_free_react'));
  const stillCallable = await db.value(
    `SELECT COUNT(*)::int FROM customer_board b WHERE b.username = 'cr_prem_react' AND ${C.callableSql('b')}`);
  check('a Reactivated VIP-tier customer is not touched by the rule', stillCallable === 1);
  const regularOut = await db.value(
    `SELECT COUNT(*)::int FROM customer_board b WHERE b.username = 'cr_react' AND ${C.callableSql('b')}`);
  check('a regular Reactivated customer is not callable', regularOut === 0);

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
