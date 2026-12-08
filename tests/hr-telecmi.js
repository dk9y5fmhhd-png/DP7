'use strict';

/* HR manages TeleCMI IDs: add, update, remove, test, and nothing else.
   Run on a throw-away database: node tests/hr-telecmi.js
   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3998';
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

  const LOGINS = ['t_ht_hr', 't_ht_c1', 't_ht_c2', 't_ht_office', 't_ht_plain'];
  const cleanup = async () => {
    await db.query('DELETE FROM users WHERE login_id = ANY($1)', [LOGINS]);
    await db.query("DELETE FROM roles WHERE key IN ('t_ht_caller','t_ht_office')");
  };
  await cleanup();
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_ht_caller', 'ht caller', '{mycalls}', TRUE)");
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_ht_office', 'ht office', '{mycalls,vip_customers}', TRUE)");
  rbac.invalidate();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (login, role, agent) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval, telecmi_agent_id, daily_target)
     VALUES ($1, $1, $2, $3, '{}', FALSE, $4, 77) RETURNING id`, [login, hash, role, agent || null]);
  const hr = await mk('t_ht_hr', 'hr');
  const c1 = await mk('t_ht_c1', 't_ht_caller', '5001_1111111');
  const c2 = await mk('t_ht_c2', 't_ht_caller');
  const office = await mk('t_ht_office', 't_ht_office', '5001_2222222');
  const plain = await mk('t_ht_plain', 't_ht_caller');

  const agent = (id) => db.row('SELECT telecmi_agent_id AS a, telecmi_password_enc IS NOT NULL AS p, name, role, daily_target, nodep_target, dep_target, team FROM users WHERE id = $1', [id]);

  const h = await login('t_ht_hr', 'test1234');
  check('HR signs in', h.ok);
  let r = await h.req('/hr/telecmi');
  check('TeleCMI IDs page opens for HR', r.status === 200);
  check('  lists the callers', r.text.includes('t_ht_c1') && r.text.includes('t_ht_c2'));
  check('  shows an existing ID', r.text.includes('5001_1111111'));
  check('  Office staff are not listed', !r.text.includes('t_ht_office') && !r.text.includes('5001_2222222'));
  check('  HR itself is not listed', !/<td class="muted">t_ht_hr</.test(r.text));
  check('  no targets, customer counts or role boxes', !/daily_target|nodep|Daily target|name="role"|name="password"|Assigned/i.test(r.text));
  check('  menu has the page', /href="\/hr\/telecmi"/.test(r.text));
  const t = csrf(r.text);

  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: '5001_3333333', telecmi_password: 'pw-one' }, t);
  let a = await agent(c2.id);
  check('HR adds an ID and password', a.a === '5001_3333333' && a.p === true);
  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: '5001_4444444' }, t);
  a = await agent(c2.id);
  check('HR updates the ID (old password dropped for a new ID)', a.a === '5001_4444444' && a.p === false);
  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: '5001_4444444', telecmi_password: 'pw-two' }, t);
  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: '5001_4444444' }, t);
  a = await agent(c2.id);
  check('Saving the same ID without a password keeps the saved one', a.a === '5001_4444444' && a.p === true);
  await h.post(`/hr/telecmi/${c2.id}/remove`, {}, t);
  a = await agent(c2.id);
  check('HR removes the ID and its password', a.a === null && a.p === false);
  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: '5001_4444444', telecmi_password: 'pw-three' }, t);
  check('HR adds it back (remove, add again, apply)', (await agent(c2.id)).a === '5001_4444444');

  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: 'not an id' }, t);
  check('A wrong-looking ID is refused', (await agent(c2.id)).a === '5001_4444444');
  await h.post(`/hr/telecmi/${c2.id}`, { telecmi_agent_id: '' }, t);
  check('An empty ID does not clear it (Remove does)', (await agent(c2.id)).a === '5001_4444444');

  const before = await agent(office.id);
  await h.post(`/hr/telecmi/${office.id}`, { telecmi_agent_id: '5001_9999999' }, t);
  await h.post(`/hr/telecmi/${office.id}/remove`, {}, t);
  const after = await agent(office.id);
  check('HR cannot change an Office staff account', before.a === after.a && after.a === '5001_2222222');
  await h.post(`/hr/telecmi/${hr.id}`, { telecmi_agent_id: '5001_9999999' }, t);
  check('HR cannot set an ID on the HR account itself', (await agent(hr.id)).a === null);
  await h.post('/hr/telecmi/abc', { telecmi_agent_id: '5001_9999999' }, t);
  await h.post(`/hr/telecmi/${c1.id}`, { telecmi_agent_id: '5001_1111111', name: 'Hacked', role: 'super_admin', daily_target: '1', nodep_target: '1', team: 'acquisition' }, t);
  const c1row = await agent(c1.id);
  check('Extra fields are ignored: name, role, targets and team unchanged',
    c1row.name === 't_ht_c1' && c1row.role === 't_ht_caller' && c1row.daily_target === 77 && c1row.team !== 'acquisition');

  const noCsrf = await h.post(`/hr/telecmi/${c1.id}/remove`, {}, 'wrong-token');
  check('Without the right CSRF token nothing happens', noCsrf.status === 403 && (await agent(c1.id)).a === '5001_1111111', String(noCsrf.status));
  const test = await h.post('/hr/telecmi/test', { user_id: String(c1.id), telecmi_agent_id: '', telecmi_password: '' }, t);
  check('Test login answers (no password set → says so)', test.status === 200 && /"ok":false/.test(test.text), test.text.slice(0, 80));

  check('Audit log records the changes', Number(await db.value(
    "SELECT COUNT(*)::int FROM audit_log WHERE action = 'telecmi_agent' AND login_id = 't_ht_hr'")) >= 4);

  console.log('--- everything else stays closed to HR');
  const closed = ['/users', `/users/${c1.id}/telecmi`, '/users/telecmi-test', '/customers', '/assign', '/callers', '/settings'];
  const open = [];
  for (const p of closed) {
    const x = p.includes('/telecmi') && p.startsWith('/users/') ? await h.post(p, { telecmi_agent_id: '5001_5555555' }, t) : await h.req(p);
    if (x.status !== 403 && x.status !== 404) open.push(`${p} ${x.status}`);
  }
  check('Users page and every user action refused', !open.length, open.join(', '));
  check('HR cannot edit user details', (await h.post(`/users/${c1.id}/update`, { name: 'x', role: 'admin' }, t)).status === 403);
  check('HR cannot delete users', (await h.post(`/users/${c1.id}/delete`, {}, t)).status === 403);

  console.log('--- other people');
  const p = await login('t_ht_plain', 'test1234');
  check('A caller cannot open the page', (await p.req('/hr/telecmi')).status === 403);
  check('A caller cannot post to it', (await p.post(`/hr/telecmi/${c1.id}/remove`, {}, t)).status === 403 && (await agent(c1.id)).a === '5001_1111111');
  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  check('Super Admin can open it', (await sa.req('/hr/telecmi')).status === 200);
  check('The built-in HR role has the permission', (await db.value("SELECT 'hr_telecmi' = ANY(permissions) FROM roles WHERE key = 'hr'")) === true);

  await cleanup();
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('✗ crashed:', e); process.exit(2); });
