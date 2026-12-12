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
    await db.query("DELETE FROM roles WHERE key = 't_hr_caller'");
  };
  await cleanup();

  // A caller role that has My Calls and nothing else.
  await db.query("INSERT INTO roles (key, name, permissions, takes_customers) VALUES ('t_hr_caller', 't_hr caller', '{mycalls}', TRUE)");
  require('../src/lib/rbac').invalidate();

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
    name: 'T HR Staff', login_id: 't_hr_staff', password: 'test1234', role: 't_hr_caller',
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

  r = await sa.req('/hr/staff');
  check('Super Admin can open Staff Activity', r.status === 200);
  const row = (r.text.split('T HR Staff')[1] || '').split('</tr>')[0];
  const times = row.match(/\b\d{2}:\d{2}\b/g) || [];
  check('Staff row shows login and logout times', times.length >= 2 && !row.includes('Still logged in'), times.join(' '));

  console.log('--- HR session');
  const h = await login('t_hr', 'test1234');
  check('HR signs in and lands on the Calling Report', h.status === 302 && h.location === '/hr', `${h.status} ${h.location}`);
  r = await h.req('/hr');
  check('Calling Report opens', r.status === 200);
  check('  shows the caller and their calls', r.text.includes('T HR Staff') && /<strong>2<\/strong>/.test(r.text));
  check('  shows no login/logout times or talk time', !/Talk time|Still logged in|Not logged in|Logout/.test(r.text));
  check('  menu has only Finance, Calling Report, TeleCMI IDs, WhatsApp numbers, WhatsApp history, Login Approvals and Security',
    [...r.text.matchAll(/class="nav-item[^"]*" href="([^"]+)"/g)].map((m) => m[1]).join(' ') === '/finance /hr /hr/telecmi /whatsapp/numbers /whatsapp/history /approvals /security');
  const old = await h.req('/hr?from=2026-01-05&to=2026-01-05');
  check('  an earlier day shows that day (no calls then)', old.status === 200 && !/<strong>2<\/strong>/.test(old.text.split('Caller-wise')[1] || ''));
  check('Home sends HR to the Calling Report', (await h.req('/')).location === '/hr');
  check('Security page opens', (await h.req('/security')).status === 200);

  const closed = ['/customers', '/customers/hrtest_cust', '/calling', '/calling/my', '/calls', '/new-clients',
    '/vip/vip', '/whatsapp', '/whatsapp/templates', '/upload', '/add-data', '/reports', '/reports/level', '/reports/weekly',
    '/hr/staff', '/withdrawals', '/followups', '/daily', '/assign', '/callers', '/users', '/settings', '/backup',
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
  console.log('--- callers on a number get Click-to-WhatsApp');
  // Test customers and messages on the test number (existing tables only).
  await db.query("DELETE FROM customers WHERE username IN ('hrtest_wa', 'hrtest_vip')");
  const waCust = await db.row(
    "INSERT INTO customers (username, mobile, status, assigned_to) VALUES ('hrtest_wa', '9876543210', 'no_deposit', $1) RETURNING id", [staff.id]);
  const vipCust = await db.row(
    "INSERT INTO customers (username, mobile, status) VALUES ('hrtest_vip', '9876543211', 'active') RETURNING id");
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE id = $1", [vipCust.id]);
  const msg = (cust, dir, body, key, n) => db.row(
    `INSERT INTO whatsapp_messages (session_id, customer_id, direction, remote_jid, number, conversation_key, body,
                                    provider_message_id, message_at, sent_by, sent_by_name)
     VALUES ($1, $2, $3, $4, $5, $4, $6, $7, NOW(), $8, $9) RETURNING id`,
    [num.id, cust, dir, key, n, body, `hrtest-${key}-${dir}-${body}`, dir === 'out' ? staff.id : null, dir === 'out' ? 't_hr_staff' : null]);
  await msg(waCust.id, 'out', 'hrtest hello normal', '919876543210@s.whatsapp.net', '919876543210');
  const inNormal = await msg(waCust.id, 'in', 'hrtest reply normal', '919876543210@s.whatsapp.net', '919876543210');
  await msg(vipCust.id, 'in', 'hrtest hello vip', '919876543211@s.whatsapp.net', '919876543211');
  const stranger = await msg(null, 'in', 'hrtest from a stranger', '919800000001@s.whatsapp.net', '919800000001');

  // As on the live system: the phone is linked and a first-message template exists.
  await db.query("UPDATE whatsapp_sessions SET status = 'connected' WHERE id = $1", [num.id]);
  await db.query("DELETE FROM whatsapp_templates WHERE name = 'hrtest_tpl'");
  await db.query("INSERT INTO whatsapp_templates (name, language, body) VALUES ('hrtest_tpl', 'en', 'Hello {1}')");
  // staff (page access: My Calls only) is ticked on the number above
  const sc = await login('t_hr_staff', 'test1234');
  let x = await sc.req('/whatsapp');
  check('Caller on a number opens WhatsApp without a separate tick', x.status === 200);
  x = await sc.req('/calling/my?tab=nodep&all=1&full=1');
  check('  My Calls shows the WhatsApp button for their customer', x.text.includes('/whatsapp/customer/hrtest_wa'));
  x = await sc.req('/whatsapp/customer/hrtest_wa');
  check('  chat page opens with the reply and template send boxes', x.status === 200 && /class="wa-reply"/.test(x.text) && /hrtest_tpl/.test(x.text));
  check('  not for a customer who is not theirs', (await sc.req('/whatsapp/customer/hrtest_vip')).status === 403);
  await h.post(`/whatsapp/numbers/${num.id}`, { label: 'T HR phone 1b', daily_cap: '90' }, wt); // HR unticks the caller
  check('Unticked from every number: WhatsApp closes again', (await sc.req('/whatsapp')).status === 403);
  await h.post(`/whatsapp/numbers/${num.id}`, { label: 'T HR phone 1b', daily_cap: '90', user_id: String(staff.id) }, wt);

  console.log('--- HR reads WhatsApp history (read only)');
  x = await h.req('/whatsapp/history');
  check('HR opens WhatsApp history', x.status === 200);
  check('  sees normal customers\' and unknown contacts\' messages',
    x.text.includes('hrtest hello normal') && x.text.includes('hrtest reply normal') && x.text.includes('hrtest from a stranger'));
  check('  not VIP customers\' messages', !x.text.includes('hrtest hello vip'));
  check('  no full mobile numbers', !x.text.includes('9876543210') && !x.text.includes('919800000001'));
  x = await h.req(`/whatsapp/chat/${inNormal.id}`);
  check('Opening a chat goes to the read-only customer chat', x.status === 302 && /\/whatsapp\/customer\/hrtest_wa/.test(x.location || ''));
  x = await h.req('/whatsapp/customer/hrtest_wa');
  check('  read-only chat shows the messages and no send box',
    x.status === 200 && x.text.includes('hrtest reply normal') && /Read only/.test(x.text) && !/name="text"|class="wa-send"|name="template_id"/.test(x.text));
  check('  VIP customer\'s chat refused', (await h.req('/whatsapp/customer/hrtest_vip')).status === 403);
  x = await h.req(`/whatsapp/chat/${stranger.id}`);
  check('  unknown contact\'s chat: read only', x.status === 200 && /Read only/.test(x.text) && !/name="text"/.test(x.text));
  const before = Number(await db.value('SELECT COUNT(*)::int FROM whatsapp_messages WHERE session_id = $1', [num.id]));
  const r1 = await h.post(`/whatsapp/chat/${stranger.id}`, { text: 'hr reply' }, wt);
  const r2 = await h.post('/whatsapp/customer/hrtest_wa', { session_id: String(num.id), template_id: '1' }, wt);
  const after = Number(await db.value('SELECT COUNT(*)::int FROM whatsapp_messages WHERE session_id = $1', [num.id]));
  check('HR cannot reply or send (both refused, nothing sent)', r1.status === 403 && r2.status === 403 && before === after, `${r1.status} ${r2.status}`);
  check('HR still cannot open the inbox', (await h.req('/whatsapp')).status === 403);
  check('Opening a chat is in the audit log', Number(await db.value(
    "SELECT COUNT(*)::int FROM audit_log WHERE action = 'whatsapp_chat_view' AND login_id = 't_hr'")) >= 2);

  await db.query('DELETE FROM whatsapp_messages WHERE session_id = $1', [num.id]);
  await db.query("DELETE FROM whatsapp_templates WHERE name = 'hrtest_tpl'");
  await db.query("UPDATE whatsapp_sessions SET status = 'disconnected' WHERE id = $1", [num.id]);
  await db.query("DELETE FROM customers WHERE username IN ('hrtest_wa', 'hrtest_vip')");
  const sw = await sa.req('/whatsapp/numbers');
  check('Super Admin still sees the full page', /Do-not-contact list/.test(sw.text) && sw.text.includes('T HR phone 1b'));
  await db.query("DELETE FROM whatsapp_session_users WHERE session_id = $1", [num.id]);
  await db.query("DELETE FROM whatsapp_sessions WHERE id = $1", [num.id]);
  await db.query("DELETE FROM whatsapp_opt_outs WHERE number = '919876512345' AND source = 'manual'").catch(() => null);

  console.log('--- HR approves logins (Settings → Security)');
  const keep = await db.rows(
    "SELECT key, value FROM settings WHERE key IN ('require_login_approval', 'login_approvers', 'approval_ttl_minutes')");
  const saTok = csrf((await sa.req('/settings?tab=security')).text);
  const setSec = (fields) => sa.post('/settings/security', fields, saTok);
  let sec = await sa.req('/settings?tab=security');
  check('Settings has a Security tab with the approval options',
    sec.status === 200 && /name="login_approvers"/.test(sec.text) && /name="approval_ttl_minutes"/.test(sec.text));
  await setSec({ require_login_approval: '1', login_approvers: 'both', approval_ttl_minutes: '7' });
  await db.query("UPDATE users SET require_approval = TRUE WHERE login_id = 't_hr_staff'");

  const waiting = await login('t_hr_staff', 'test1234');
  check('Staff login waits for approval', waiting.location === '/login/waiting', String(waiting.location));
  const reqRow = await db.row(
    "SELECT id FROM login_requests WHERE login_id = 't_hr_staff' AND status = 'pending' ORDER BY id DESC LIMIT 1");
  let ap = await h.req('/approvals');
  check('HR opens Login Approvals and sees the request', ap.status === 200 && ap.text.includes('t_hr_staff'));
  check('  with the waiting time from Settings (7 minutes)', /7 minutes/.test(ap.text));
  check('  menu shows Login Approvals with a pending count',
    /href="\/approvals"/.test(ap.text) && /data-pending-approvals[^>]*>\s*[1-9]/.test(ap.text));
  check('  no "log in without approval" switches and no Users link for HR',
    !/Can log in without approval/.test(ap.text) && !/href="\/users"/.test(ap.text));
  const pj = JSON.parse((await h.req('/approvals/pending.json')).text);
  check('  live count for HR', pj.count >= 1);
  const apTok = csrf(ap.text);
  await h.post(`/approvals/${reqRow.id}/approve`, {}, apTok);
  const decided = await db.row('SELECT status, decided_by FROM login_requests WHERE id = $1', [reqRow.id]);
  check('HR approves: request approved, recorded as HR', decided.status === 'approved' && decided.decided_by === hrId);
  check('  the staff member is let in', /"status":"approved"/.test((await waiting.req('/login/status')).text));
  check('  approval is in the audit log', Number(await db.value(
    "SELECT COUNT(*)::int FROM audit_log WHERE action = 'login_approve' AND login_id = 't_hr'")) >= 1);
  const tg = await h.post(`/approvals/user/${staff.id}/toggle`, {}, apTok);
  check('HR cannot turn approval off for an account', tg.status === 403 &&
    (await db.value("SELECT require_approval FROM users WHERE login_id = 't_hr_staff'")) === true);

  await setSec({ require_login_approval: '1', login_approvers: 'super_admin', approval_ttl_minutes: '7' });
  ap = await h.req('/approvals');
  check('"Super Admin only": HR is refused at once', ap.status === 403);
  check('  and Login Approvals leaves the HR menu', !/href="\/approvals"/.test((await h.req('/hr')).text));
  check('  Super Admin still approves', (await sa.req('/approvals')).status === 200);
  await setSec({ require_login_approval: '1', login_approvers: 'both', approval_ttl_minutes: '7' });
  check('Back to "HR and Super Admin": HR can open it again', (await h.req('/approvals')).status === 200);
  check('Staff cannot open Login Approvals', (await (await login('t_plain_appr_none', 'x')).req('/approvals')).status !== 200);

  for (const k of keep) await db.query('UPDATE settings SET value = $2 WHERE key = $1', [k.key, JSON.stringify(k.value)]);
  if (!keep.some((k) => k.key === 'login_approvers')) await db.query("DELETE FROM settings WHERE key IN ('login_approvers', 'approval_ttl_minutes')");
  await db.query("UPDATE users SET require_approval = FALSE WHERE login_id = 't_hr_staff'");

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
