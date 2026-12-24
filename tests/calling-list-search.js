'use strict';

/* Calling List (/calling): search by User ID or mobile across every priority
   list; a caller only ever finds their own customers.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/calling-list-search.js */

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
  const cleanup = async () => {
    await db.query("DELETE FROM customers WHERE username LIKE 'cl_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 't_cl_%'");
  };
  await cleanup();
  const hash = await bcrypt.hash('test1234', 10);
  const a = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T CL A', 't_cl_a', $1, 'admin', $2, FALSE) RETURNING id`, [hash, ['priority', 'mycalls']]);
  const b = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T CL B', 't_cl_b', $1, 'admin', $2, FALSE) RETURNING id`, [hash, ['priority', 'mycalls']]);
  const add = (u, mobile, status, owner) => db.query(
    'INSERT INTO customers (username, mobile, status, assigned_to) VALUES ($1, $2, $3, $4)', [u, mobile, status, owner]);
  await add('cl_one', '9222222201', 'active', a.id);
  await add('cl_two', '9222222202', 'no_deposit', a.id);
  await add('cl_free', '9222222203', 'active', null);
  await add('cl_other', '9222222204', 'active', b.id);

  for (let i = 1; i <= 60; i++) await add(`cl_pg${String(i).padStart(2, '0')}`, `92222223${String(i).padStart(2, '0')}`, 'active', a.id);

  const sa = await login('t_cl_a', 'test1234');
  const sup = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  check('sessions open', sa.ok && sup.ok);
  const plain = await sa.req('/calling?p=P3');
  check('the search box is on the page', /name="q"/.test(plain.text));

  let r = await sa.req('/calling?p=P3&q=cl_one');
  check('a caller finds their customer by User ID whichever list is open', inList(r.text, 'cl_one'));
  r = await sa.req('/calling?p=P3&q=CL_TWO');
  check('upper and lower case do not matter', inList(r.text, 'cl_two'));
  r = await sa.req('/calling?p=P3&q=9222222201');
  check('search by mobile works', inList(r.text, 'cl_one'));
  r = await sa.req('/calling?p=P3&q=cl_other');
  check('a caller never finds another caller\'s customer', !inList(r.text, 'cl_other') && /Nothing in your list/.test(r.text));
  r = await sa.req('/calling?p=P3&q=cl_free');
  check('a caller never finds an unassigned customer', !inList(r.text, 'cl_free'));
  r = await sup.req('/calling?p=P3&q=cl_');
  check('Super Admin finds every matching customer', ['cl_one', 'cl_two', 'cl_free', 'cl_other'].every((u) => inList(r.text, u)));
  r = await sup.req(`/calling?p=P3&q=cl_&caller=${a.id}`);
  check('the Caller filter still narrows a search', inList(r.text, 'cl_one') && !inList(r.text, 'cl_other'));
  r = await sa.req('/calling?p=P3&q=%25');
  check('a % in the search is just a character', r.status === 200 && !inList(r.text, 'cl_one'));

  // paging: the Calling List is paged, and the rows-per-page choice really changes the page
  const rowsOf = (html) => (html.match(/<td class="who">/g) || []).length;
  let p20 = await sa.req('/calling?p=P4');
  let p50 = await sa.req('/calling?p=P4&per=50');
  let p100 = await sa.req('/calling?p=P4&per=100');
  check('Calling List shows 20 rows by default', rowsOf(p20.text) === 20, rowsOf(p20.text));
  check('rows per page 50 shows 50 rows', rowsOf(p50.text) === 50, rowsOf(p50.text));
  check('rows per page 100 shows every row (60+)', rowsOf(p100.text) >= 60, rowsOf(p100.text));
  check('the pager is on the Calling List', /class="card-footer pager"/.test(p20.text) && /Next/.test(p20.text));
  const p2 = await sa.req('/calling?p=P4&page=2');
  check('page 2 shows different customers', rowsOf(p2.text) > 0 && p2.text !== p20.text);
  const sel = (p20.text.match(/<select id="pgPer"[^>]*>/) || [''])[0];
  check('the rows-per-page select has working code (no stray quotes)', /^<select id="pgPer" onchange="location\.href=this\.value \+ '[^"']*'">$/.test(sel), sel);

  await cleanup();
  const bad = results.filter((x) => !x).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
