'use strict';

/* Office Users — one page for every Office customer (100 or more deposits).

   Super Admin sees them all; staff see only their own, only of the tiers they
   hold; everyone else is refused. Mobile numbers are masked everywhere.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/office.js */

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

const NAMES = ['off_own', 'off_own_in', 'off_other', 'off_prem', 'off_prem_own', 'off_norm', 'off_free'];
const MOBILE = '9876543210';
const statBox = (html, label) => {
  const m = html.match(new RegExp(`<div class="label">${label}</div><div class="value">([\\d,]+)</div>`));
  return m ? Number(m[1].replace(/,/g, '')) : null;
};

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');

  const cleanup = async () => {
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_off_vip','t_off_both','t_off_plain')");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const base = ['customers', 'priority', 'mycalls', 'calls', 'dashboard'];
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`,
    [name, login, hash, access]
  );
  const vipOnly = await mk('T Off Vip', 't_off_vip', [...base, 'vip_customers']);
  const both = await mk('T Off Both', 't_off_both', [...base, 'vip_customers', 'premium_vip']);
  const plain = await mk('T Off Plain', 't_off_plain', ['all']);

  const add = async (username, assignee, category, status) => {
    await db.query(
      `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count)
       VALUES ($1, $3, $4, 'normal', $2, 30)`,
      [username, assignee, MOBILE, status]
    );
    await db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [username, category]);
  };
  const before = await db.row(
    `SELECT COUNT(*)::int AS n FROM customers WHERE vip_category <> 'normal'`);
  await add('off_own', vipOnly.id, 'vip', 'inactive');
  await add('off_own_in', vipOnly.id, 'vip', 'active');
  await add('off_other', plain.id, 'vip', 'active'); // someone else's customer
  await add('off_prem', vipOnly.id, 'premium_vip', 'active'); // assigned, but no Premium tier
  await add('off_prem_own', both.id, 'premium_vip', 'reactivated');
  await add('off_norm', vipOnly.id, 'normal', 'inactive'); // not an Office customer
  await add('off_free', null, 'high_value_vip', 'inactive');

  console.log('--- Super Admin');
  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  check('Super Admin signs in', sa.ok);
  let r = await sa.req('/office');
  check('Office Users opens', r.status === 200 && r.text.includes('Office Users'));
  check('  sees every Office customer of every tier',
    ['off_own', 'off_own_in', 'off_other', 'off_prem', 'off_prem_own', 'off_free'].every((n) => r.text.includes(n)));
  check('  does not list a normal customer', !r.text.includes('off_norm'));
  check('  total counts all Office customers', statBox(r.text, 'Total customers') === before.n + 6,
    `${statBox(r.text, 'Total customers')} vs ${before.n + 6}`);
  check('  the mobile number is masked', !r.text.includes(MOBILE));
  check('  Level column names the tier', r.text.includes('Premium VIP') && r.text.includes('High Value'));
  check('  assigned caller shown', r.text.includes('T Off Vip'));
  r = await sa.req('/office?status=inactive');
  check('  filter: inactive only', r.text.includes('off_own<') && r.text.includes('off_free') && !r.text.includes('off_own_in'));
  r = await sa.req('/office?tier=premium');
  check('  filter: Premium tier only', r.text.includes('off_prem_own') && !r.text.includes('off_own<') && !r.text.includes('off_free'));
  r = await sa.req('/office?q=off_free');
  check('  search by username', r.text.includes('off_free') && !r.text.includes('off_own_in'));
  r = await sa.req(`/office?q=${MOBILE.slice(0, 6)}`);
  check('  Super Admin may search by number', r.text.includes('off_own_in'));

  console.log('--- Office staff (VIP only)');
  const vs = await login('t_off_vip', 'test1234');
  check('VIP staff signs in', vs.ok);
  r = await vs.req('/office');
  check('opens Office Users', r.status === 200);
  check('  sees own VIP customers', r.text.includes('off_own<') && r.text.includes('off_own_in'));
  check('  not another caller\'s customer', !r.text.includes('off_other'));
  check('  not a tier they do not hold, even when assigned', !r.text.includes('off_prem'));
  check('  not an unassigned customer', !r.text.includes('off_free'));
  check('  not a normal customer', !r.text.includes('off_norm'));
  check('  total = 2, Active 1, Inactive 1',
    statBox(r.text, 'Total customers') === 2 && statBox(r.text, 'Active') === 1 && statBox(r.text, 'Inactive') === 1,
    `${statBox(r.text, 'Total customers')}/${statBox(r.text, 'Active')}/${statBox(r.text, 'Inactive')}`);
  check('  no number on the page', !r.text.includes(MOBILE));
  r = await vs.req(`/office?q=${MOBILE.slice(0, 6)}`);
  check('  cannot search by number', !r.text.includes('off_own'));
  r = await vs.req('/office?tier=premium');
  check('  asking for another tier shows nothing of it', !r.text.includes('off_prem'));
  r = await vs.req('/');
  check('menu shows Office Users', r.text.includes('href="/office"'));

  console.log('--- Office staff (VIP + Premium)');
  const bs = await login('t_off_both', 'test1234');
  r = await bs.req('/office');
  check('sees own Premium customer', r.text.includes('off_prem_own'));
  check('  not the VIP customers of someone else', !r.text.includes('off_own'));
  check('  Level filter offered', r.text.includes('name="tier"'));

  console.log('--- Staff without a VIP tier');
  const ps = await login('t_off_plain', 'test1234');
  check('plain staff signs in', ps.ok);
  r = await ps.req('/office');
  check('Office Users refused', r.status === 403);
  check('  no customer leaks', !r.text.includes('off_'));
  r = await ps.req('/customers');
  check('menu has no Office Users link', !r.text.includes('href="/office"'));

  console.log('--- Not signed in');
  const anon = session();
  r = await anon.req('/office');
  check('redirected to login', r.status === 302 && /login/.test(r.location || ''));

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
