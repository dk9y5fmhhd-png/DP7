'use strict';

/* VIP / Premium VIP / High Value access.

   A VIP-tier customer is seen only by the Super Admin, or by staff who have
   that tier ticked AND to whom the customer is assigned. Tiers are never part
   of "All pages", and VIP customers can only be assigned to staff with access.

   Run: node tests/vip.js   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3995';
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
  s.ok = out.status === 302;
  return s;
}

const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};

const CUSTOMERS = ['viptest_own', 'viptest_other', 'viptest_prem', 'viptest_norm', 'viptest_free', 'viptest_free2',
  'viptest_new', 'viptest_n2'];

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');

  const cleanup = async () => {
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [CUSTOMERS]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_vip_staff','t_vip_staff2','t_plain_staff')");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const pages = ['customers', 'priority', 'mycalls', 'calls', 'reports', 'level_report', 'dashboard'];
  const vipStaff = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T VIP Staff', 't_vip_staff', $1, 'admin', $2, FALSE) RETURNING id`,
    [hash, [...pages, 'vip_customers']]
  );
  const plain = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T Plain Staff', 't_plain_staff', $1, 'admin', '{all}', FALSE) RETURNING id`,
    [hash]
  );

  // Customers are inserted as normal and then promoted, the way sync does it,
  // so the assignment trigger does not stop the test's own setup.
  const add = async (username, assignee, category) => {
    await db.query(
      `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count)
       VALUES ($1, '9876500000', 'inactive', 'normal', $2, 30)`,
      [username, assignee]
    );
    await db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [username, category]);
  };
  await add('viptest_own', vipStaff.id, 'vip');
  await add('viptest_other', plain.id, 'vip'); // VIP sitting with staff who has no access
  await add('viptest_prem', vipStaff.id, 'premium_vip'); // assigned, but no Premium access
  await add('viptest_norm', plain.id, 'normal');
  await add('viptest_free', null, 'vip');
  await add('viptest_free2', null, 'vip');

  console.log('--- seeing customers');
  const vs = await login('t_vip_staff', 'test1234');
  check('VIP staff signs in', vs.ok);
  let r = await vs.req('/vip/vip');
  check('VIP staff opens VIP Customer page', r.status === 200);
  check('  sees own VIP customer', r.text.includes('viptest_own'));
  check('  not a VIP customer of another caller', !r.text.includes('viptest_other'));
  check('  not an unassigned VIP customer', !r.text.includes('viptest_free'));
  check('VIP staff refused the Premium page', (await vs.req('/vip/premium')).status === 403);
  check('VIP staff refused the High Value page', (await vs.req('/vip/high-value')).status === 403);
  r = await vs.req('/customers');
  check('Customers: own VIP shown, own Premium hidden', r.text.includes('viptest_own') && !r.text.includes('viptest_prem'));
  check('Customer page: Premium refused even though assigned', (await vs.req('/customers/viptest_prem')).status === 403);
  check('Customer page: own VIP opens', (await vs.req('/customers/viptest_own')).status === 200);
  check('Calling list hides Premium', !(await vs.req('/calling?p=P1')).text.includes('viptest_prem'));

  const ps = await login('t_plain_staff', 'test1234');
  check('"All pages" staff refused the VIP page', (await ps.req('/vip/vip')).status === 403);
  r = await ps.req('/');
  check('"All pages" staff has no VIP menu', r.status === 200 && !r.text.includes('href="/vip/'));
  r = await ps.req('/customers');
  check('Customers: assigned VIP hidden, normal shown', !r.text.includes('viptest_other') && r.text.includes('viptest_norm'));
  check('Customer page: VIP refused', (await ps.req('/customers/viptest_other')).status === 403);
  check('My Calls hides VIP', !(await ps.req('/calling/my?all=1&full=1')).text.includes('viptest_other'));
  for (const p of ['/reports/level?sort=user_asc', '/reports?quiet=all', '/reports/weekly', '/', '/calls']) {
    r = await ps.req(p);
    check(`${p} opens without VIP names`, r.status === 200 && !/viptest_(own|other|prem|free)/.test(r.text), `status ${r.status}`);
  }
  let t = csrf((await ps.req('/customers')).text);
  r = await ps.post('/calls/call', { username: 'viptest_other' }, t);
  check('Calling a hidden VIP customer is refused', (await db.value(
    "SELECT COUNT(*)::int FROM calls WHERE username = 'viptest_other'")) === 0);

  console.log('--- Super Admin and assignment');
  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  check('Super Admin signs in', sa.ok);
  r = await sa.req('/vip/vip');
  check('Super Admin sees every VIP customer', ['viptest_own', 'viptest_other', 'viptest_free'].every((u) => r.text.includes(u)));
  check('  caller without access is flagged', r.text.includes('no access'));
  check('  assign list offers only staff with access', r.text.includes('t_vip_staff') && !r.text.includes('(t_plain_staff)'));
  t = csrf(r.text);
  const owner = (u) => db.value('SELECT assigned_to FROM customers WHERE username = $1', [u]);

  await sa.post('/vip/vip/assign', { username: 'viptest_free', caller_id: String(plain.id) }, t);
  check('VIP page: assigning to staff without access refused', (await owner('viptest_free')) === null);
  await sa.post('/vip/vip/assign', { username: 'viptest_free', caller_id: String(vipStaff.id) }, t);
  check('VIP page: assigning to staff with access works', (await owner('viptest_free')) === vipStaff.id);
  check('  and that staff now sees it', (await vs.req('/vip/vip')).text.includes('viptest_free'));

  t = csrf((await sa.req('/customers')).text);
  r = await sa.post('/customers/assign', { username: ['viptest_free2', 'viptest_norm'], caller_id: String(plain.id) }, t);
  check('Customers bulk assign: VIP skipped, normal assigned',
    (await owner('viptest_free2')) === null && (await owner('viptest_norm')) === plain.id);

  t = csrf((await sa.req('/assign')).text);
  await sa.post('/assign/manual', { username: 'viptest_free2', caller_id: String(plain.id) }, t);
  check('Assignment page: VIP skipped for staff without access', (await owner('viptest_free2')) === null);

  const plan = await require('../src/lib/split').buildPlan({ callerIds: [plain.id, vipStaff.id], scope: 'unassigned' });
  const planned = [...plan.plan.values()].flat();
  check('Auto-split never takes VIP customers', !planned.includes('viptest_free2'));

  const A = require('../src/lib/assign');
  const prev = await A.parse([['username', 'caller'], ['viptest_free2', 't_plain_staff'], ['viptest_norm', 't_vip_staff']]);
  check('Assignment Excel: VIP row to staff without access is rejected in preview',
    prev.stats.vipBlocked === 1 && prev.rows.length === 1 && prev.rows[0].username === 'viptest_norm');

  let blocked = false;
  try {
    await db.query('UPDATE customers SET assigned_to = $1 WHERE username = $2', [plain.id, 'viptest_free2']);
  } catch (err) {
    blocked = /cannot be assigned/.test(err.message);
  }
  check('Database refuses a direct VIP assignment to staff without access', blocked);
  await db.query('UPDATE customers SET assigned_to = NULL WHERE username = $1', ['viptest_own']);
  check('Unassigning a VIP customer is always allowed', (await owner('viptest_own')) === null);
  await db.query('UPDATE customers SET assigned_to = $1 WHERE username = $2', [vipStaff.id, 'viptest_own']);

  console.log('--- VIP customers go to VIP office staff automatically');
  const V = require('../src/lib/vip-access');
  const office = async (key) => (await db.rows(
    'SELECT id FROM users WHERE is_staff_role(role) AND user_has_perm(id, $1)', [key])).map((u) => u.id);
  await add('viptest_new', plain.id, 'normal');
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username = 'viptest_new'"); // just became VIP
  const auto = await V.autoAssign();
  let vipOffice = await office('vip_customers');
  check('A customer who just became VIP moves to VIP office staff', vipOffice.includes(await owner('viptest_new')), `moved ${auto.moved}`);
  check('A VIP customer with a non-VIP caller moves too', vipOffice.includes(await owner('viptest_other')));
  check('An unassigned VIP customer is assigned', vipOffice.includes(await owner('viptest_free2')));
  check('Customers already with VIP office staff stay put', (await owner('viptest_own')) === vipStaff.id);
  check('Nobody without VIP access holds a VIP customer', Number(await db.value(
    `SELECT COUNT(*)::int FROM customers c WHERE c.vip_category = 'vip'
        AND NOT (c.assigned_to = ANY($1::int[]))`, [vipOffice])) === 0);
  const premOffice = await office('premium_vip');
  if (!premOffice.length) {
    check('A tier with no VIP office staff is left alone', (await owner('viptest_prem')) === vipStaff.id);
  }

  // A new VIP office member with no customers gets the next one.
  const second = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T VIP Staff 2', 't_vip_staff2', $1, 'admin', '{vip_customers}', FALSE) RETURNING id`, [hash]);
  await add('viptest_n2', null, 'normal');
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username = 'viptest_n2'");
  await V.autoAssign();
  check('New VIP customers go to the VIP office member with the fewest', (await owner('viptest_n2')) === second.id);

  // Taking VIP access away moves that member's VIP customers to the others.
  await db.query("UPDATE users SET page_access = '{}' WHERE id = $1", [second.id]);
  await V.autoAssign();
  vipOffice = await office('vip_customers');
  check('Removing a member\'s VIP access moves their VIP customers', vipOffice.includes(await owner('viptest_n2')));
  await db.query('DELETE FROM users WHERE id = $1', [second.id]);

  console.log('--- access changes apply at once');
  await db.query("UPDATE users SET page_access = array_remove(page_access, 'vip_customers') WHERE id = $1", [vipStaff.id]);
  check('Removing VIP access closes the page without re-login', (await vs.req('/vip/vip')).status === 403);
  check('  and hides the customers', !(await vs.req('/customers')).text.includes('viptest_own'));

  console.log('--- Office Users: remarks and cadence pages, and the 100-deposit line');
  const CU = require('../src/lib/customers');
  const cfg = await CU.thresholds();
  check('Office Users start at 100 deposits', CU.vipForCount(99, cfg) === 'normal' && CU.vipForCount(100, cfg) === 'vip',
    `99→${CU.vipForCount(99, cfg)} 100→${CU.vipForCount(100, cfg)}`);
  check('Premium starts at 150 and High Value at 200', CU.vipForCount(150, cfg) === 'premium_vip' && CU.vipForCount(200, cfg) === 'high_value_vip');
  await db.query("UPDATE users SET page_access = '{all,followups,cadence}' WHERE id = $1", [plain.id]);
  for (const u of ['viptest_own', 'viptest_norm']) {
    await db.query(
      `INSERT INTO remark_events (username, action_type, action_date, note, caller_id) VALUES ($1, 'Interested', CURRENT_DATE, 'office-wall', $2)`,
      [u, plain.id]);
    await db.query(
      `INSERT INTO followups (username, action_type, action_date, response, created_by) VALUES ($1, 'Interested', CURRENT_DATE, 'office-wall', $2)`,
      [u, plain.id]);
  }
  await db.query(`UPDATE customers SET next_touch_on = CURRENT_DATE - 10, do_not_contact = FALSE, deposit_count = 30
                   WHERE username IN ('viptest_other', 'viptest_norm')`);
  const wide = '/followups?from=2000-01-01&to=2999-12-31';
  r = await ps.req(wide);
  check('Remarks Report (staff with the page): normal customer shown', r.status === 200 && r.text.includes('viptest_norm'), String(r.status));
  check('Remarks Report: VIP customer\'s remarks hidden', !r.text.includes('viptest_own'));
  r = await sa.req(wide);
  check('Remarks Report: Super Admin sees both', r.text.includes('viptest_norm') && r.text.includes('viptest_own'));
  r = await ps.req('/cadence');
  check('Cadence (staff with the page): overdue VIP customer hidden', r.status === 200 && !r.text.includes('viptest_other'), String(r.status));
  check('Cadence: overdue normal customer shown', r.text.includes('viptest_norm'));
  r = await sa.req('/cadence');
  check('Cadence: Super Admin sees the VIP customer', r.text.includes('viptest_other'));
  await db.query("DELETE FROM remark_events WHERE note = 'office-wall'");
  await db.query("DELETE FROM followups WHERE response = 'office-wall'");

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
