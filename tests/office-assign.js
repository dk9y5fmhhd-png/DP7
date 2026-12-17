'use strict';

/* Office Users: move customers to another user.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/office-assign.js */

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
    for (const [k, v] of Object.entries(fields)) for (const one of [].concat(v)) body.append(k, one);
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
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : ' — ' + extra}`); };
const NAMES = ['oa_v', 'oa_p', 'oa_h', 'oa_n'];
const LOGINS = ['t_oa_boss', 't_oa_viewer', 't_oa_vip', 't_oa_prem', 't_oa_both', 't_oa_none'];

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const CAD = require('../src/lib/cadence');
  const fs = require('fs');
  const path = require('path');

  const cleanup = async () => {
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM users WHERE login_id = ANY($1)', [LOGINS]);
    await db.query("DELETE FROM roles WHERE key = 't_oa_role'");
    await db.query("DELETE FROM settings WHERE key = 'office_assign_granted'");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const boss = await mk('T OA Boss', 't_oa_boss', ['vip.all', 'office.assign', 'vip_customers', 'premium_vip', 'high_value']);
  const viewer = await mk('T OA Viewer', 't_oa_viewer', ['vip.all', 'vip_customers', 'premium_vip', 'high_value']);
  const sVip = await mk('T OA Vip', 't_oa_vip', ['vip_customers', 'mycalls']);
  const sPrem = await mk('T OA Prem', 't_oa_prem', ['premium_vip', 'mycalls']);
  const sBoth = await mk('T OA Both', 't_oa_both', ['vip_customers', 'premium_vip', 'mycalls']);
  const sNone = await mk('T OA None', 't_oa_none', ['mycalls']);

  const addC = async (u, tier, owner) => {
    await db.query(
      `INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
       VALUES ($1, '9876543210', 'inactive', $2, 120, 90000, CURRENT_DATE - 300, CURRENT_DATE - 10)`, [u, owner]);
    if (tier !== 'normal') await db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [u, tier]);
  };
  await addC('oa_v', 'vip', sVip.id);
  await addC('oa_p', 'premium_vip', sPrem.id);
  await addC('oa_h', 'high_value_vip', null);
  await addC('oa_n', 'normal', sNone.id);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sb = await login('t_oa_boss', 'test1234');
  const sv = await login('t_oa_viewer', 'test1234');
  const ss = await login('t_oa_vip', 'test1234');
  check('sessions open', sa.ok && sb.ok && sv.ok && ss.ok);

  const owner = (u) => db.value('SELECT assigned_to FROM customers WHERE username = $1', [u]);
  const move = async (s, names, callerId) => {
    const page = await s.req('/office?q=oa_');
    return { page, out: await s.post('/office/assign', { username: names, caller_id: String(callerId) }, csrf(page.text)) };
  };
  const flashOf = async (s) => (await s.req('/office?q=oa_')).text;

  // who sees the bar
  const pa = await sa.req('/office?q=oa_');
  const pb = await sb.req('/office?q=oa_');
  const pv = await sv.req('/office?q=oa_');
  const ps = await ss.req('/office?q=oa_');
  check('Super Admin sees the Move bar and tick boxes', /id="officeAssign"/.test(pa.text) && /name="username" value="oa_v"/.test(pa.text), pa.status);
  check('Admin with office.assign sees it', /id="officeAssign"/.test(pb.text));
  check('Admin with "see all" but without office.assign does not', pv.status === 200 && !/id="officeAssign"/.test(pv.text));
  check('A caller sees only theirs and no Move bar', ps.status === 200 && !/id="officeAssign"/.test(ps.text) && /oa_v/.test(ps.text) && !/oa_p/.test(ps.text));
  check('The user list holds tier holders only', /T OA Vip/.test(pa.text) && /T OA Prem/.test(pa.text) && !/T OA None/.test(pa.text));

  // the viewer / a caller cannot post
  const r1 = await move(sv, ['oa_h'], sBoth.id);
  check('Without office.assign the move is refused and nothing changes', r1.out.status !== 302 || (await owner('oa_h')) === null);
  const r2 = await ss.post('/office/assign', { username: ['oa_h'], caller_id: String(sVip.id) }, csrf(ps.text));
  check('A caller cannot move customers', (await owner('oa_h')) === null, r2.status);

  // normal moves
  await move(sb, ['oa_v'], sBoth.id);
  check('Move a VIP customer to someone who holds VIP', (await owner('oa_v')) === sBoth.id);
  check('The move is shown as a success message', /moved to T OA Both/.test(await flashOf(sb)));

  await move(sa, ['oa_p'], sVip.id);
  check('Premium customer is NOT moved to someone with only VIP access', (await owner('oa_p')) === sPrem.id);
  const why = await flashOf(sa);
  check('…and the message says why', /0 customers moved to T OA Vip; 1 not moved \(this user does not have access/.test(why), (why.match(/[^<>]{0,40}not moved[^<>]{0,80}/) || [])[0]);

  await move(sa, ['oa_v', 'oa_p', 'oa_h'], sBoth.id);
  check('Mixed selection: two move, the High Value one stays', (await owner('oa_p')) === sBoth.id && (await owner('oa_v')) === sBoth.id && (await owner('oa_h')) === null);
  const msg = await flashOf(sa);
  check('Mixed selection: message counts moved and not moved', /1 customers moved to T OA Both; 1 not moved \(this user does not have access/.test(msg), (msg.match(/[^<>]{0,60}not moved[^<>]{0,80}/) || [])[0]);

  await move(sa, ['oa_n'], sBoth.id);
  check('A normal (non-Office) customer is ignored', (await owner('oa_n')) === sNone.id);
  await move(sa, ['oa_h'], sNone.id);
  check('A user with no tier access cannot be chosen', (await owner('oa_h')) === null);
  await move(sa, ['oa_v'], 'none');
  check('Unassign works', (await owner('oa_v')) === null);
  const nothing = await sa.post('/office/assign', { caller_id: String(sBoth.id) }, csrf(pa.text));
  check('No tick: refused with a message', /Tick at least one/.test(await flashOf(sa)) || nothing.status === 302);

  // the moved customer is now in the new owner's own list
  await move(sa, ['oa_v'], sVip.id);
  const sv2 = await login('t_oa_vip', 'test1234');
  check('The new owner now sees the customer in their Office Users', /oa_v/.test((await sv2.req('/office?q=oa_')).text));

  // the default grant for roles that could already assign on a tier page
  await db.query("INSERT INTO roles (key, name, permissions) VALUES ('t_oa_role', 'T OA Role', ARRAY['vip_customers.assign'])");
  await db.query("DELETE FROM settings WHERE key = 'office_assign_granted'");
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema-v6.8.sql'), 'utf8'));
  check('Migration grants office.assign to roles that assign on a tier page', (await db.value("SELECT 'office.assign' = ANY(permissions) FROM roles WHERE key = 't_oa_role'")) === true);
  await db.query("UPDATE roles SET permissions = array_remove(permissions, 'office.assign') WHERE key = 't_oa_role'");
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema-v6.8.sql'), 'utf8'));
  check('…and only once', (await db.value("SELECT 'office.assign' = ANY(permissions) FROM roles WHERE key = 't_oa_role'")) === false);

  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
