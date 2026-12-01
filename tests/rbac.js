'use strict';

/* Roles & permissions (Settings → Roles & permissions).

   Custom roles, permission changes applying on the next click, Super-Admin-
   only permissions, the locked Super Admin role, "can be given customers",
   VIP tiers through a role (down to the database trigger), the HR approval
   switch staying in one place, and the default-deny address table.

   Run: node tests/rbac.js   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3988';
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
  s.location = out.location;
  s.token = csrf((await s.req('/security')).text);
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
  const hash = await bcrypt.hash('test1234', 10);

  const keepHr = await db.row("SELECT permissions FROM roles WHERE key = 'hr'");
  const keepApprovers = await db.row("SELECT value FROM settings WHERE key = 'login_approvers'");
  const cleanup = async () => {
    await db.query("DELETE FROM customers WHERE username LIKE 'rbtest\\_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 'rbtest\\_%'");
    await db.query("DELETE FROM roles WHERE key IN ('rbtest_team_lead', 'rbtest_empty', 'rbtest_temp')");
  };
  await cleanup();
  const staff = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('rbtest_staff', 'rbtest_staff', $1, 'admin', '{customers}', FALSE) RETURNING id`, [hash]);
  await db.query("INSERT INTO customers (username, status, assigned_to) VALUES ('rbtest_c_other', 'active', $1)", [staff.id]);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');

  console.log('--- the Roles page');
  let r = await sa.req('/settings?tab=roles');
  check('Super Admin sees the three built-in roles', r.status === 200 && ['Super Admin', 'Staff', 'HR'].every((n) => r.text.includes(n)));
  r = await sa.req('/settings?tab=roles&role=super_admin');
  check('  Super Admin role is locked (no form to change it)', /cannot be changed or deleted/.test(r.text) && !/action="\/settings\/roles\/super_admin"/.test(r.text));
  const tok = csrf(r.text);
  await sa.post('/settings/roles/super_admin', { name: 'X', perm: ['users'] }, tok);
  check('  and a forged change to it is refused', (await db.value("SELECT permissions FROM roles WHERE key = 'super_admin'")).join() === '*');

  console.log('--- a custom role');
  await sa.post('/settings/roles', { name: 'rbtest team lead', description: 'Leads a team', copy_from: 'admin' }, tok);
  check('Super Admin creates "rbtest team lead"', Boolean(await db.value("SELECT 1 FROM roles WHERE key = 'rbtest_team_lead'")));
  await sa.post('/settings/roles/rbtest_team_lead', {
    name: 'rbtest Team Lead', description: 'Leads a team', takes_customers: '1',
    perm: ['dashboard', 'customers', 'customers.all', 'reports', 'priority', 'users', 'settings'],
  }, tok);
  const tl = await db.row("SELECT permissions, takes_customers FROM roles WHERE key = 'rbtest_team_lead'");
  check('Ticked permissions are saved', ['customers', 'customers.all', 'reports'].every((k) => tl.permissions.includes(k)) && tl.takes_customers);
  check('Super-Admin-only permissions (Users, Settings) cannot be given', !tl.permissions.includes('users') && !tl.permissions.includes('settings'));
  check('The change is in the audit log', Number(await db.value("SELECT COUNT(*)::int FROM audit_log WHERE action = 'role_update' AND detail LIKE 'rbtest_team_lead%'")) >= 1);

  await sa.post('/users/create', { name: 'rbtest Lead', login_id: 'rbtest_lead', password: 'test1234', role: 'rbtest_team_lead' }, csrf((await sa.req('/users')).text));
  const lead = await db.row("SELECT id, role FROM users WHERE login_id = 'rbtest_lead'");
  check('A user can be given the custom role on the Users page', lead && lead.role === 'rbtest_team_lead');
  await db.query("UPDATE users SET require_approval = FALSE WHERE id = $1", [lead.id]);

  let tlS = await login('rbtest_lead', 'test1234');
  r = await tlS.req('/customers?q=rbtest_c_other');
  check('Team Lead sees ALL customers (customers.all)', r.status === 200 && r.text.includes('href="/customers/rbtest_c_other"'));
  check('Team Lead opens Client Reports', (await tlS.req('/reports')).status === 200);
  const blocked = [];
  for (const p of ['/users', '/settings', '/settings?tab=roles', '/backup', '/upload', '/add-data', '/approvals', '/hr', '/whatsapp/numbers', '/assign']) {
    const x = await tlS.req(p);
    if (x.status !== 403) blocked.push(`${p} ${x.status}`);
  }
  check('Everything not given is refused', !blocked.length, blocked.join(', '));
  check('Team Lead cannot change roles', (await tlS.post('/settings/roles/rbtest_team_lead', { perm: ['users'] }, tlS.token)).status === 403);
  const nav = [...(await tlS.req('/')).text.matchAll(/class="nav-item[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
  check('Menu shows only what the role allows', nav.includes('/customers') && nav.includes('/reports') && !nav.includes('/users') && !nav.includes('/settings'), nav.join(' '));

  await sa.post('/settings/roles/rbtest_team_lead', {
    name: 'rbtest Team Lead', takes_customers: '1', perm: ['dashboard', 'customers', 'customers.all', 'priority'],
  }, tok);
  r = await tlS.req('/reports');
  check('Changing a role signs its people out on the next click', r.status === 302 && r.location === '/login?changed=1', `${r.status} ${r.location}`);
  check('  with a message saying why', /Your access was changed/.test((await tlS.req('/login?changed=1')).text));
  tlS = await login('rbtest_lead', 'test1234');
  check('  after signing in again the removed page is refused', (await tlS.req('/reports')).status === 403);
  await sa.post('/settings/roles/rbtest_team_lead', { name: 'rbtest Team Lead', takes_customers: '1', perm: ['dashboard', 'customers', 'priority'] }, tok);
  tlS = await login('rbtest_lead', 'test1234');
  check('Without "all customers" only their own are shown', !(await tlS.req('/customers?q=rbtest_c_other')).text.includes('href="/customers/rbtest_c_other"'));

  console.log('--- my permissions, and action buttons');
  const me = async (s) => JSON.parse((await s.req('/me/permissions')).text);
  let mine = await me(tlS);
  check('/me/permissions lists role, permissions and pages',
    mine.role.key === 'rbtest_team_lead' && mine.permissions.includes('customers') && !mine.permissions.includes('reports')
    && mine.pages.some((p) => p.url === '/customers') && !mine.pages.some((p) => p.url === '/reports') && mine.all === false);
  check('  signed out gets no permissions', (await session().req('/me/permissions')).status !== 200);
  r = await tlS.req('/customers');
  check('Without "assign, flag, delete" the buttons are hidden', r.status === 200 && !r.text.includes('data-checkable') && !r.text.includes('formaction="/customers/delete-selected"') && !r.text.includes('action="/customers/clear"'));
  check('  while the Super Admin has them', (await sa.req('/customers')).text.includes('data-checkable'));
  const before = await db.value("SELECT assigned_to FROM customers WHERE username = 'rbtest_c_other'");
  r = await tlS.post('/customers/assign', { username: 'rbtest_c_other', caller_id: String(lead.id) }, tlS.token);
  check('  and the action itself is refused', r.status === 403
    && (await db.value("SELECT assigned_to FROM customers WHERE username = 'rbtest_c_other'")) === before);

  console.log('--- more than one role');
  await sa.post('/settings/roles', { name: 'rbtest temp' }, tok);
  await sa.post('/settings/roles/rbtest_temp', { name: 'rbtest temp', perm: ['reports', 'upload'] }, tok);
  const usersTok = csrf((await sa.req('/users')).text);
  const giveExtra = (extra, until) => sa.post(`/users/${lead.id}/update`, {
    name: 'rbtest Lead', role: 'rbtest_team_lead', extra_roles_form: '1',
    ...(extra ? { extra_role: extra, [`until_${extra}`]: until || '' } : {}),
  }, usersTok);
  await giveExtra('rbtest_temp', '2099-01-01');
  check('Adding an extra role signs that person out', (await tlS.req('/customers')).location === '/login?changed=1');
  tlS = await login('rbtest_lead', 'test1234');
  check('The extra role opens its pages in the app', (await tlS.req('/reports')).status === 200 && (await tlS.req('/upload')).status === 200);
  check('  main role pages still open', (await tlS.req('/customers')).status === 200);
  mine = await me(tlS);
  check('  and shows in /me/permissions with its end date',
    mine.extra_roles.length === 1 && mine.extra_roles[0].until === '2099-01-01' && mine.permissions.includes('upload'));
  check('  Clear data stays hidden without that permission', !(await tlS.req('/upload')).text.includes('action="/upload/clear"'));
  check('  the database agrees', (await db.value("SELECT user_has_perm($1, 'upload')", [lead.id])) === true);
  await sa.post(`/users/${lead.id}/update`, { name: 'rbtest Lead', role: 'rbtest_team_lead' }, usersTok);
  check('A form without the extra-roles section keeps them (no sign-out)',
    (await tlS.req('/reports')).status === 200);
  await sa.post('/settings/roles/rbtest_temp/delete', {}, tok);
  check('A role held as an extra role cannot be deleted', Boolean(await db.value("SELECT 1 FROM roles WHERE key = 'rbtest_temp'")));
  await db.query("UPDATE user_roles SET until = CURRENT_DATE WHERE user_id = $1", [lead.id]);
  check('It still works on its last day', (await tlS.req('/reports')).status === 200);
  await db.query("UPDATE user_roles SET until = CURRENT_DATE - 1 WHERE user_id = $1", [lead.id]);
  check('The day after, it has ended by itself', (await tlS.req('/reports')).status === 403
    && (await db.value("SELECT user_has_perm($1, 'upload')", [lead.id])) === false);
  await giveExtra('super_admin');
  check('Super Admin can never be added as an extra role',
    Number(await db.value("SELECT COUNT(*)::int FROM user_roles WHERE user_id = $1 AND role = 'super_admin'", [lead.id])) === 0);
  await giveExtra(null);
  await sa.post('/settings/roles/rbtest_temp/delete', {}, tok);
  check('Once unticked, the temporary role can be deleted', !(await db.value("SELECT 1 FROM roles WHERE key = 'rbtest_temp'")));
  tlS = await login('rbtest_lead', 'test1234');

  console.log('--- "can be given customers"');
  const A = require('../src/lib/assign');
  await db.query("INSERT INTO customers (username, status) VALUES ('rbtest_c_free', 'active')");
  let prev = await A.parse([['username', 'caller'], ['rbtest_c_free', 'rbtest_lead']]);
  check('A caller role is offered for assignment', prev.rows.length === 1);
  await sa.post('/settings/roles/rbtest_team_lead', { name: 'rbtest Team Lead', perm: ['dashboard', 'customers', 'priority'] }, tok);
  prev = await A.parse([['username', 'caller'], ['rbtest_c_free', 'rbtest_lead']]);
  check('Switched off: no longer a caller', prev.rows.length === 0 && prev.stats.badCaller === 1);

  console.log('--- VIP tiers through a role');
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username = 'rbtest_c_free'");
  let refused = false;
  try { await db.query("UPDATE customers SET assigned_to = $1 WHERE username = 'rbtest_c_free'", [lead.id]); } catch { refused = true; }
  check('Database refuses a VIP customer to a role without the tier', refused);
  await sa.post('/settings/roles/rbtest_team_lead', { name: 'rbtest Team Lead', takes_customers: '1', perm: ['dashboard', 'customers', 'priority', 'vip_customers'] }, tok);
  await db.query("UPDATE customers SET assigned_to = $1 WHERE username = 'rbtest_c_free'", [lead.id]);
  tlS = await login('rbtest_lead', 'test1234');
  check('Given the tier through the role: allowed', (await db.value("SELECT assigned_to FROM customers WHERE username = 'rbtest_c_free'")) === lead.id);
  check('  and the VIP page opens for them', (await tlS.req('/vip/vip')).status === 200 && (await tlS.req('/vip/vip')).text.includes('rbtest_c_free'));
  check('SQL and the app agree on permissions',
    (await db.value("SELECT user_has_perm($1, 'vip_customers')", [lead.id])) === true
    && (await db.value("SELECT user_has_perm($1, 'premium_vip')", [lead.id])) === false
    && (await db.value("SELECT user_has_perm(id, 'anything') FROM users WHERE role = 'super_admin' LIMIT 1")) === true);

  console.log('--- VIP by Excel, tier given only by the role');
  await db.query("UPDATE customers SET assigned_to = NULL WHERE username = 'rbtest_c_free'");
  const vipFile = [['username', 'caller'], ['rbtest_c_free', 'rbtest_lead']];
  prev = await A.parse(vipFile);
  check('Excel preview accepts a VIP customer for a caller whose role has the tier',
    prev.rows.length === 1 && prev.stats.vipBlocked === 0, JSON.stringify(prev.stats));
  const done = await A.apply(prev.rows, { fileName: 'rbtest.xlsx', total: 1 });
  check('  and applying it assigns the customer',
    done.applied === 1 && (await db.value("SELECT assigned_to FROM customers WHERE username = 'rbtest_c_free'")) === lead.id);
  await db.query("UPDATE customers SET assigned_to = NULL, vip_category = 'premium_vip' WHERE username = 'rbtest_c_free'");
  prev = await A.parse(vipFile);
  check('  a tier the role does not have is still refused', prev.rows.length === 0 && prev.stats.vipBlocked === 1);
  await db.query("UPDATE customers SET vip_category = 'vip', assigned_to = $1 WHERE username = 'rbtest_c_free'", [lead.id]);
  await db.query("DELETE FROM assign_imports WHERE file_name = 'rbtest.xlsx'");

  console.log('--- deleting roles');
  await sa.post('/settings/roles/rbtest_team_lead/delete', {}, tok);
  check('A role still in use cannot be deleted', Boolean(await db.value("SELECT 1 FROM roles WHERE key = 'rbtest_team_lead'")));
  await sa.post('/settings/roles/admin/delete', {}, tok);
  check('Built-in roles cannot be deleted', Boolean(await db.value("SELECT 1 FROM roles WHERE key = 'admin'")));
  await db.query("UPDATE customers SET assigned_to = NULL WHERE username = 'rbtest_c_free'");
  await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [lead.id]);
  await sa.post('/settings/roles/rbtest_team_lead/delete', {}, tok);
  check('Once nobody has it, it is deleted', !(await db.value("SELECT 1 FROM roles WHERE key = 'rbtest_team_lead'")));

  console.log('--- HR approvals: one switch, two places');
  await sa.post('/settings/security', { require_login_approval: '1', login_approvers: 'super_admin', approval_ttl_minutes: '5' }, tok);
  check('Security "Super Admin only" removes "Approve logins" from the HR role',
    !(await db.value("SELECT permissions FROM roles WHERE key = 'hr'")).includes('approvals'));
  r = await sa.req('/settings?tab=roles&role=hr');
  check('  and the Roles page shows it unticked', !/name="perm" value="approvals" checked/.test(r.text));
  const hrPerms = (await db.value("SELECT permissions FROM roles WHERE key = 'hr'"));
  await sa.post('/settings/roles/hr', { name: 'HR', perm: [...hrPerms, 'approvals', 'approvals.decide'] }, tok);
  r = await sa.req('/settings?tab=security');
  check('Ticking it on the Roles page shows "HR and Super Admin" in Security', /<option value="both" selected/.test(r.text));

  // restore
  await db.query("UPDATE roles SET permissions = $1 WHERE key = 'hr'", [keepHr.permissions]);
  if (keepApprovers) await db.query("UPDATE settings SET value = $1 WHERE key = 'login_approvers'", [JSON.stringify(keepApprovers.value)]);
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
