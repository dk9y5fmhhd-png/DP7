'use strict';

/* HR role: sees only the Staff Activity report and its own Security page.
   No customers, deposits, settings — and never counted as a caller.

   Run: node tests/hr.js   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3994';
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
  s.status = out.status;
  s.location = out.location;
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
  const cleanup = async () => {
    await db.query("DELETE FROM customers WHERE username = 'hrtest_cust'");
    await db.query("DELETE FROM users WHERE login_id IN ('t_hr','t_hr_staff')");
  };
  await cleanup();

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  check('Super Admin signs in', sa.status === 302);
  let r = await sa.req('/users');
  check('Users page offers the HR role', r.text.includes('value="hr"'));
  const t = csrf(r.text);

  // page_access sent on purpose: HR must ignore it.
  await sa.post('/users/create', {
    name: 'T HR', login_id: 't_hr', password: 'test1234', role: 'hr', page_access: ['customers', 'all'],
  }, t);
  await sa.post('/users/create', {
    name: 'T HR Staff', login_id: 't_hr_staff', password: 'test1234', role: 'admin', page_access: ['mycalls'],
  }, t);
  const hr = await db.row("SELECT id, role, page_access FROM users WHERE login_id = 't_hr'");
  check('HR account created with no page grants', hr && hr.role === 'hr' && hr.page_access.length === 0);
  await db.query("UPDATE users SET require_approval = FALSE WHERE login_id IN ('t_hr','t_hr_staff')");

  // Some activity for the report.
  const staff = await db.row("SELECT id FROM users WHERE login_id = 't_hr_staff'");
  await db.query(
    `INSERT INTO calls (username, caller_id, status, duration_sec) VALUES
       ('hrtest_cust', $1, 'answered', 125), ('hrtest_cust', $1, 'initiated', 0)`,
    [staff.id]
  );
  await db.query(
    "INSERT INTO remark_events (caller_id, username, action_type) VALUES ($1, 'hrtest_cust', 'Interested')",
    [staff.id]
  );

  // The staff member signs in and out, so both times show.
  const st = await login('t_hr_staff', 'test1234');
  const st2 = csrf((await st.req('/calling/my')).text);
  await st.post('/logout', {}, st2);

  r = await sa.req('/hr');
  check('Super Admin can open Staff Activity', r.status === 200);
  const row = (r.text.split('T HR Staff')[1] || '').split('</tr>')[0];
  const times = row.match(/\b\d{2}:\d{2}\b/g) || [];
  check('Staff row shows login and logout times', times.length >= 2 && !row.includes('Still logged in'), times.join(' '));

  console.log('--- HR session');
  const h = await login('t_hr', 'test1234');
  check('HR signs in and lands on Staff Activity', h.status === 302 && h.location === '/hr', `${h.status} ${h.location}`);
  r = await h.req('/hr');
  check('Staff Activity opens', r.status === 200);
  check('  shows the employee and their calls', r.text.includes('T HR Staff') && /<strong>2<\/strong>/.test(r.text));
  check('  shows no customer usernames', !r.text.includes('hrtest_cust'));
  check('  menu has only Staff Activity, WhatsApp numbers and Security',
    [...r.text.matchAll(/class="nav-item[^"]*" href="([^"]+)"/g)].map((m) => m[1]).join(' ') === '/hr /whatsapp/numbers /security');
  check('  no date picker or earlier days', !/name="d"|Previous day|last 7 days/i.test(r.text));
  const old = await h.req('/hr?d=2026-01-05');
  check('  an earlier date in the address still shows today',
    old.status === 200 && old.text.includes('T HR Staff') && /<strong>2<\/strong>/.test(old.text));
  check('Home sends HR to Staff Activity', (await h.req('/')).location === '/hr');
  check('Security page opens', (await h.req('/security')).status === 200);

  const closed = ['/customers', '/customers/hrtest_cust', '/calling', '/calling/my', '/calls', '/new-clients',
    '/vip/vip', '/whatsapp', '/whatsapp/history', '/whatsapp/templates', '/whatsapp/customer/hrtest_cust', '/upload', '/add-data', '/reports', '/reports/level', '/reports/weekly',
    '/followups', '/daily', '/assign', '/callers', '/users', '/settings', '/backup', '/approvals',
    '/HR/../customers', '//customers', '/hrx'];
  const open = [];
  for (const p of closed) {
    const x = await h.req(p);
    if (x.status !== 403 && x.status !== 404) open.push(`${p} ${x.status}`);
  }
  check(`every other page refused (${closed.length} tried)`, !open.length, open.join(', '));
  const ht = csrf((await h.req('/hr')).text);
  const write = await h.post('/customers/assign', { username: 'x', caller_id: '1' }, ht);
  check('HR cannot post to admin actions', write.status === 403);

  console.log('--- HR manages WhatsApp numbers');
  await db.query("DELETE FROM whatsapp_sessions WHERE label LIKE 'T HR phone%'");
  await db.query("INSERT INTO whatsapp_opt_outs (number, source) VALUES ('919876512345', 'manual') ON CONFLICT DO NOTHING").catch(() => null);
  let w = await h.req('/whatsapp/numbers');
  check('HR opens WhatsApp numbers', w.status === 200 && /Add a number/.test(w.text));
  check('  no do-not-contact list (customer numbers), no inbox / templates tabs, no Settings link',
    !/Do-not-contact list|12345|href="\/whatsapp\/templates"|href="\/whatsapp"|href="\/settings"/.test(w.text));
  const wt = csrf(w.text);
  await h.post('/whatsapp/numbers', { label: 'T HR phone 1', daily_cap: '120' }, wt);
  const num = await db.row("SELECT id, daily_cap, created_by FROM whatsapp_sessions WHERE label = 'T HR phone 1' AND deleted_at IS NULL");
  const hrId = (await db.row("SELECT id FROM users WHERE login_id = 't_hr'")).id;
  check('HR adds a number', num && num.daily_cap === 120 && num.created_by === hrId);
  await h.post(`/whatsapp/numbers/${num.id}`, { label: 'T HR phone 1b', daily_cap: '90', user_id: String(staff.id) }, wt);
  const upd = await db.row('SELECT label, daily_cap FROM whatsapp_sessions WHERE id = $1', [num.id]);
  const who = await db.value('SELECT COUNT(*)::int FROM whatsapp_session_users WHERE session_id = $1 AND user_id = $2', [num.id, staff.id]);
  check('HR edits it and picks who may send', upd.label === 'T HR phone 1b' && upd.daily_cap === 90 && who === 1);
  check('HR opens the QR link page', (await h.req(`/whatsapp/numbers/${num.id}/link`)).status === 200);
  check('HR cannot touch the do-not-contact list', (await h.post('/whatsapp/opt-outs', { number: '919876500099' }, wt)).status === 403);
  check('HR cannot add message templates', (await h.post('/whatsapp/templates', { name: 'x', language: 'en', body: 'x' }, wt)).status === 403);
  check('Adding a number is in the audit log', Number(await db.value(
    "SELECT COUNT(*)::int FROM audit_log WHERE action = 'whatsapp_number_add' AND login_id = 't_hr'")) >= 1);
  const sw = await sa.req('/whatsapp/numbers');
  check('Super Admin still sees the full page', /Do-not-contact list/.test(sw.text) && sw.text.includes('T HR phone 1b'));
  await db.query("DELETE FROM whatsapp_session_users WHERE session_id = $1", [num.id]);
  await db.query("DELETE FROM whatsapp_sessions WHERE id = $1", [num.id]);
  await db.query("DELETE FROM whatsapp_opt_outs WHERE number = '919876512345' AND source = 'manual'").catch(() => null);

  console.log('--- HR is never a caller');
  const callerLoad = await sa.req('/callers');
  check('HR not listed on Caller Load', !callerLoad.text.includes('T HR<') && !callerLoad.text.includes('>t_hr<'));
  const A = require('../src/lib/assign');
  await db.query("INSERT INTO customers (username, status) VALUES ('hrtest_cust', 'no_deposit')");
  const prev = await A.parse([['username', 'caller'], ['hrtest_cust', 't_hr']]);
  check('Assignment Excel rejects HR as a caller', prev.stats.badCaller === 1 && !prev.rows.length);

  console.log('--- role change applies at once');
  await db.query("UPDATE users SET role = 'admin', page_access = '{customers}' WHERE login_id = 't_hr'");
  check('After a role change HR fence lifts without re-login', (await h.req('/customers')).status === 200);
  await db.query("UPDATE users SET role = 'hr', page_access = '{}' WHERE login_id = 't_hr'");
  check('…and comes back when made HR again', (await h.req('/customers')).status === 403);

  await db.query("DELETE FROM calls WHERE username = 'hrtest_cust'");
  await db.query("DELETE FROM remark_events WHERE username = 'hrtest_cust'");
  await db.query("DELETE FROM customers WHERE username = 'hrtest_cust'");
  await cleanup();
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('✗ crashed:', e);
  process.exit(2);
});
