'use strict';

/* Mobile numbers stay masked for HR and callers on every page, and cannot
   be found out through search.
   Run on a throw-away database: node tests/mobile-mask.js
   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3999';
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
  const C = require('../src/lib/customers');

  const FULL = '9123456789';
  const NAMES = ['mm_one', 'mm_two', 'mm_vip'];
  const cleanup = async () => {
    await db.query('DELETE FROM calls WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM followups WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM deposits WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_mm_hr','t_mm_caller','t_mm_other','t_mm_office')");
    await db.query("DELETE FROM roles WHERE key IN ('t_mm_caller','t_mm_office')");
  };
  await cleanup();
  const perms = '{mycalls,priority,customers,due,calls,newclients,dashboard,reports,level_report,daily_report,weekly_report,whatsapp,whatsapp.send,remarks.add,calls.dial}';
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_mm_caller', 'mm caller', $1, TRUE)", [perms]);
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_mm_office', 'mm office', $1, TRUE)", [perms.replace('}', ',vip_customers}')]);
  rbac.invalidate();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (login, role) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $1, $2, $3, '{}', FALSE) RETURNING id`, [login, hash, role]);
  await mk('t_mm_hr', 'hr');
  const caller = await mk('t_mm_caller', 't_mm_caller');
  const office = await mk('t_mm_office', 't_mm_office');

  const add = async (u, owner, mobile, status = 'inactive') => {
    await db.query(`INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, last_deposit, first_deposit)
                    VALUES ($1, $2, $3, $4, 4, 4000, CURRENT_DATE - 20, CURRENT_DATE - 60)`, [u, mobile, status, owner]);
    await db.query(`INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count, txn_id)
                    VALUES (CURRENT_DATE - 20, $1, $2, 1000, 'successful', 1, $3)`, [u, mobile, 'mm-' + u]);
  };
  await add('mm_one', caller.id, FULL);
  await add('mm_two', caller.id, '9000011111');
  await add('mm_vip', office.id, '9555566666');
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username = 'mm_vip'");
  await db.query(`INSERT INTO calls (username, caller_id, status) VALUES ('mm_one', $1, 'answered')`, [caller.id]);
  await db.query(`INSERT INTO followups (username, action_type, action_date, created_by) VALUES ('mm_one', 'Interested', CURRENT_DATE, $1)`, [caller.id]);

  check('Masking keeps only the first two and last two digits', C.maskMobile(FULL) === '91******89', C.maskMobile(FULL));

  const digits = [FULL, '9000011111', '9555566666', '+91' + FULL, '91' + FULL];
  const leaks = (html) => digits.filter((d) => html.includes(d));

  async function sweep(who, s, pages) {
    let opened = 0;
    const bad = [];
    for (const p of pages) {
      const r = await s.req(p);
      if (r.status === 200) opened++;
      const l = leaks(r.text);
      if (l.length) bad.push(`${p}: ${l.join(',')}`);
    }
    check(`${who}: no full mobile number on ${pages.length} pages (${opened} opened)`, !bad.length && opened >= Math.min(4, pages.length - 2), bad.join(' | ') || `${opened} opened`);
  }

  const common = ['/', '/customers', '/customers/mm_one', '/customers?q=mm_one', '/calling', '/calling?p=P1', '/calling/my?all=1&full=1',
    '/calling/due', '/new-clients', '/calls', '/reports', '/reports/level', '/reports/daily', '/reports/weekly',
    '/whatsapp', '/whatsapp/history', '/followups', '/notifications'];
  const cs = await login('t_mm_caller', 'test1234');
  check('Caller signs in', cs.ok);
  await sweep('Caller', cs, common);

  const h = await login('t_mm_hr', 'test1234');
  check('HR signs in', h.ok);
  await sweep('HR', h, ['/hr', '/hr?q=mm_one', '/hr/telecmi', '/whatsapp/numbers', '/whatsapp/history', ...common]);

  console.log('--- search cannot give a number away');
  let r = await cs.req(`/customers?q=${FULL}`);
  check('Caller searching the full number finds nothing', !r.text.includes('>mm_one<') && !/\/customers\/mm_one/.test(r.text));
  r = await cs.req('/customers?q=91234');
  check('  nor a part of it', !/\/customers\/mm_one/.test(r.text));
  r = await cs.req('/customers?q=mm_one');
  check('Caller searching by username still works', /mm_one/.test(r.text));
  r = await cs.req('/customers');
  check('Search box tells callers it is for usernames', !/username or mobile/.test(r.text));
  r = await h.req(`/hr?q=${FULL}`);
  check('HR searching the full number finds nothing', !/>mm_one</.test(r.text.split('Customer-wise')[1] || ''));

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  r = await sa.req(`/customers?q=${FULL}`);
  check('Super Admin may still find a customer by number', /\/customers\/mm_one/.test(r.text));
  r = await sa.req('/customers');
  check('  and sees the masked number in the list', r.text.includes('91******89'));

  console.log('--- no unmask control anywhere');
  const all = (await cs.req('/customers/mm_one')).text + (await cs.req('/customers')).text + (await h.req('/hr')).text;
  check('No "show number" / unmask button or parameter', !/unmask|reveal|show.?number|show.?mobile|\?full_mobile|mobile=full/i.test(all));
  for (const q of ['?unmask=1', '?mask=0', '?show_mobile=1', '?reveal=1']) {
    const x = await cs.req('/customers/mm_one' + q);
    if (leaks(x.text).length) check(`Parameter ${q} does not unmask`, false);
  }
  check('No query parameter unmasks a number', true);

  await cleanup();
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('✗ crashed:', e); process.exit(2); });
