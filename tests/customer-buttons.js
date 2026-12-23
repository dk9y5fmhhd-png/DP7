'use strict';

/* Customers page: Call and WhatsApp buttons on each row (not for Do Not Contact).

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/customer-buttons.js */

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
const results = [];
const check = (name, ok) => { results.push(!!ok); console.log(`${ok ? '✓' : '✗'} ${name}`); };

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  await db.query("DELETE FROM customers WHERE username LIKE 'cb_%'");
  await db.query(`INSERT INTO customers (username, mobile) VALUES ('cb_ok', '9000000001'), ('cb_dnc', '9000000002')`);
  await db.query("UPDATE customers SET do_not_contact = TRUE WHERE username = 'cb_dnc'");

  const s = session();
  const page = await s.req('/login');
  await s.post('/login', { login_id: process.env.SMOKE_LOGIN, password: process.env.SMOKE_PASSWORD }, csrf(page.text));
  const list = await s.req('/customers?q=cb_');
  const row = (u) => (list.text.split('<tr>').find((t) => t.includes(`<strong>${u}</strong>`)) || '');
  check('page opens', list.status === 200);
  check('Call button on a normal customer', /data-dial="cb_ok"[^>]*data-dial-url="\/calls\/call"/.test(row('cb_ok')));
  check('WhatsApp button on a normal customer', row('cb_ok').includes('/whatsapp/customer/cb_ok'));
  check('buttons are icon only (no words)', /data-dial="cb_ok"[^>]*>\s*<svg[^>]*>[\s\S]*?<\/svg>\s*<\/button>/.test(row('cb_ok')));
  check('no buttons for Do Not Contact', row('cb_dnc') && !row('cb_dnc').includes('data-dial=') && !row('cb_dnc').includes('data-wa'));

  await db.query("DELETE FROM customers WHERE username LIKE 'cb_%'");
  const bad = results.filter((x) => !x).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
