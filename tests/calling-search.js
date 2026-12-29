'use strict';

/* My Calls: search finds a caller's own customers by User ID or mobile, even
   when they are not due today, in either tab; never another caller's.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/calling-search.js */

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
    await db.query("DELETE FROM customers WHERE username LIKE 'cs_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 't_cs_%'");
  };
  await cleanup();
  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, ['mycalls']]);
  const a = await mk('T CS A', 't_cs_a');
  const b = await mk('T CS B', 't_cs_b');
  const add = (u, mobile, status, owner, ahead) => db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, next_touch_on)
     VALUES ($1, $2, $3, $4, ${ahead ? "CURRENT_DATE + 20" : 'NULL'})`, [u, mobile, status, owner]);
  await add('cs_due', '9111111101', 'active', a.id, false);
  await add('cs_ahead', '9111111102', 'active', a.id, true);       // scheduled 20 days ahead
  await add('cs_newid', '9111111103', 'no_deposit', a.id, true);   // other tab, also ahead
  await add('cs_other', '9111111104', 'active', b.id, false);      // someone else's

  const s = await login('t_cs_a', 'test1234');
  check('caller logs in', s.ok);
  const plain = await s.req('/calling/my?tab=dep');
  check('search box is on the page', /name="q"/.test(plain.text));
  check('a customer scheduled ahead is hidden without a search', !inList(plain.text, 'cs_ahead'));

  check('Upcoming follow-ups: a date 20 days ahead says "20 days", not "-20 days"', />20 days</.test(plain.text) && !/-20 days/.test(plain.text));

  let r = await s.req('/calling/my?tab=dep&q=cs_ahead');
  check('search by User ID finds a customer scheduled ahead', inList(r.text, 'cs_ahead'));
  r = await s.req('/calling/my?tab=dep&q=CS_AHEAD');
  check('search ignores upper/lower case', inList(r.text, 'cs_ahead'));
  r = await s.req('/calling/my?tab=dep&q=cs_newid');
  check('search finds a customer from the other tab', inList(r.text, 'cs_newid'));
  r = await s.req('/calling/my?tab=dep&q=9111111102');
  check('search by mobile works', inList(r.text, 'cs_ahead'));
  r = await s.req('/calling/my?tab=dep&q=cs_other');
  check('never finds another caller\'s customer', !inList(r.text, 'cs_other') && /Nothing in your list/.test(r.text));
  r = await s.req('/calling/my?tab=dep&q=cs_');
  check('partial text finds all own customers', ['cs_due', 'cs_ahead', 'cs_newid'].every((u) => inList(r.text, u)) && !inList(r.text, 'cs_other'));
  r = await s.req('/calling/my?tab=dep&q=%25');
  check('a % in the search is just a character', !inList(r.text, 'cs_due') && r.status === 200);

  await cleanup();
  const bad = results.filter((x) => !x).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
