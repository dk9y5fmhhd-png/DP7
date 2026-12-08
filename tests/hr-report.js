'use strict';

/* HR Customer Calling Report: regular customers only, mobiles masked,
   Office Users (VIP tiers) and their callers never shown.
   Run on a throw-away database: node tests/hr-report.js
   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3997';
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
  const rbac = require('../src/lib/rbac');

  const NAMES = ['hrr_act', 'hrr_ina', 'hrr_rea', 'hrr_new', 'hrr_vip'];
  const cleanup = async () => {
    await db.query('DELETE FROM calls WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM remark_events WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM followups WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_hrr_hr','t_hrr_c1','t_hrr_c2','t_hrr_office')");
    await db.query("DELETE FROM roles WHERE key IN ('t_hrr_caller','t_hrr_office')");
  };
  await cleanup();
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_hrr_caller', 'hrr caller', '{mycalls}', TRUE)");
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_hrr_office', 'hrr office', '{mycalls,vip_customers}', TRUE)");
  rbac.invalidate();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (login, role) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $1, $2, $3, '{}', FALSE) RETURNING id`, [login, hash, role]);
  const hr = await mk('t_hrr_hr', 'hr');
  const c1 = await mk('t_hrr_c1', 't_hrr_caller');
  const c2 = await mk('t_hrr_c2', 't_hrr_caller');
  const office = await mk('t_hrr_office', 't_hrr_office');

  const add = async (u, status, owner, cat = 'normal') => {
    await db.query(
      `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count)
       VALUES ($1, '9876543210', $2, 'normal', $3, 3)`, [u, status, owner]);
    if (cat !== 'normal') await db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [u, cat]);
  };
  await add('hrr_act', 'active', c1.id);
  await add('hrr_ina', 'inactive', c1.id);
  await add('hrr_rea', 'reactivated', c2.id);
  await add('hrr_new', 'new', c2.id);
  await add('hrr_vip', 'active', office.id, 'vip');

  const call = (u, who) => db.query(`INSERT INTO calls (username, caller_id, status, duration_sec) VALUES ($1, $2, 'answered', 30)`, [u, who]);
  const mark = (u, who, type) => db.query(`INSERT INTO remark_events (username, action_type, caller_id) VALUES ($1, $2, $3)`, [u, type, who]);
  // c1: 3 calls on regular customers; c2: 1; the office caller: 5 calls on the VIP customer.
  await call('hrr_act', c1.id); await call('hrr_act', c1.id); await call('hrr_ina', c1.id);
  await call('hrr_rea', c2.id);
  for (let i = 0; i < 5; i++) await call('hrr_vip', office.id);
  await mark('hrr_act', c1.id, 'Interested'); await mark('hrr_ina', c1.id, 'Not Interested');
  await mark('hrr_vip', office.id, 'Will Deposit'); await mark('hrr_vip', office.id, 'Will Deposit');
  await db.query(`INSERT INTO followups (username, action_type, action_date, created_by) VALUES ('hrr_act', 'Interested', CURRENT_DATE, $1)`, [c1.id]);

  const h = await login('t_hrr_hr', 'test1234');
  check('HR signs in', h.ok);
  let r = await h.req('/hr');
  check('Report opens for HR', r.status === 200);
  const cnt = (label) => Number((new RegExp(`${label}</div>\\s*<div class="value">([\\d,]+)`).exec(r.text) || [])[1]?.replace(/,/g, ''));

  check('Total callers = 2 (the Office caller is not counted)', cnt('Total callers') === 2, String(cnt('Total callers')));
  check('Total calls = 4 (the 5 VIP calls are left out)', cnt('Total calls') === 4, String(cnt('Total calls')));
  check('Call remarks = 2 (VIP remarks left out)', cnt('Call remarks') === 2, String(cnt('Call remarks')));
  check('Active 1 · Inactive 1 · Reactivated 1 · New ID 1', cnt('Active') === 1 && cnt('Inactive') === 1 && cnt('Reactivated') === 1 && cnt('New ID') === 1,
    [cnt('Active'), cnt('Inactive'), cnt('Reactivated'), cnt('New ID')].join(','));
  check('Caller-wise shows both callers, not the Office caller', r.text.includes('t_hrr_c1') && r.text.includes('t_hrr_c2') && !r.text.includes('t_hrr_office'));
  check('Remark-wise: Interested and Not Interested, no Will Deposit', /Interested/.test(r.text) && !/<td>Will Deposit<\/td>/.test(r.text));
  check('Customer-wise lists the four regular customers', ['hrr_act', 'hrr_ina', 'hrr_rea', 'hrr_new'].every((u) => r.text.includes(u)));
  check('No Office User anywhere on the page', !r.text.includes('hrr_vip'));
  check('Mobile masked, full number nowhere', !r.text.includes('9876543210') && /98\S*\d{2}|\*/.test(r.text));

  r = await h.req('/hr?q=hrr_vip');
  check('Searching an Office User by name finds nothing', !r.text.includes('hrr_vip>') && !/>hrr_vip</.test(r.text));
  r = await h.req('/hr?q=9876543210');
  check('Search by mobile number is not possible', !/>hrr_act</.test(r.text));
  r = await h.req('/hr?remark=Will+Deposit&rmode=ever');
  check('Remark filter cannot reach the Office User', !r.text.includes('hrr_vip'));
  r = await h.req('/hr?status=active');
  check('Status filter works', r.text.includes('hrr_act') && !r.text.includes('hrr_ina'));
  r = await h.req(`/hr?caller=${c2.id}`);
  check('Caller filter works', r.text.includes('hrr_rea') && !r.text.includes('hrr_act'));
  r = await h.req('/hr?remark=Interested&rmode=ever');
  check('Remark filter works for regular customers', r.text.includes('hrr_act') && !r.text.includes('hrr_ina'));
  r = await h.req('/hr?from=2020-01-01&to=2020-01-02');
  check('A day with no calls shows zero calls', cnt('Total calls') === 0);
  r = await h.req('/hr?from=bad&to=%27%3B--');
  check('Bad dates are ignored', r.status === 200);
  check('Never a full range over a year', (await h.req('/hr?from=2000-01-01&to=2026-12-31')).status === 200);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  r = await sa.req('/hr');
  check('Even the Super Admin sees no Office User in this report', r.status === 200 && !r.text.includes('hrr_vip'));
  check('HR cannot open Staff Activity', (await h.req('/hr/staff')).status === 403);
  check('Super Admin can', (await sa.req('/hr/staff')).status === 200);

  const o = await login('t_hrr_office', 'test1234');
  check('Office role (no HR page) cannot open the report', (await o.req('/hr')).status === 403);
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username = 'hrr_act'");
  r = await h.req('/hr');
  check('A customer who becomes VIP leaves the report at once', !r.text.includes('>hrr_act<') && cnt('Active') === 0, String(cnt('Active')));

  await cleanup();
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('✗ crashed:', e); process.exit(2); });
