'use strict';

/* Transfer to the language caller.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/transfer.js */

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
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : ' — ' + extra}`); };
const NAMES = ['tr_a', 'tr_b', 'tr_c', 'tr_vip'];

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const D = require('../src/lib/dates');
  const CAD = require('../src/lib/cadence');
  const today = D.todayISO();
  const tomorrow = D.addDays(today, 1);

  const cleanup = async () => {
    await db.query('DELETE FROM customer_transfers WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_tr_nidhi','t_tr_ziyad','t_tr_other','t_tr_noperm')");
  };
  await cleanup();
  await db.query("DELETE FROM settings WHERE key = 'transfer_target_id'");

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const caller = ['mycalls', 'remarks.add', 'customers.transfer'];
  const nidhi = await mk('T Nidhi', 't_tr_nidhi', caller);
  const ziyad = await mk('T Ziyad', 't_tr_ziyad', ['mycalls', 'remarks.add']);
  const other = await mk('T Other', 't_tr_other', caller);
  const noperm = await mk('T NoPerm', 't_tr_noperm', ['mycalls', 'remarks.add']);

  const add = (username, assignee) => db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
     VALUES ($1, '9876543210', 'inactive', $2, 4, 2000, CURRENT_DATE - 30, CURRENT_DATE - 10)`, [username, assignee]);
  await add('tr_a', nidhi.id);
  await add('tr_b', nidhi.id);
  await add('tr_c', other.id);
  await add('tr_vip', nidhi.id);
  await db.query("UPDATE customers SET vip_category = 'vip' WHERE username = 'tr_vip'");
  await CAD.refreshAll();

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sn = await login('t_tr_nidhi', 'test1234');
  const sz = await login('t_tr_ziyad', 'test1234');
  const so = await login('t_tr_other', 'test1234');
  const sp = await login('t_tr_noperm', 'test1234');
  check('sessions open', sa.ok && sn.ok && sz.ok && so.ok && sp.ok);

  const idOf = (u) => db.value('SELECT id FROM customers WHERE username = $1', [u]);
  const send = async (s, u, extra = {}) => {
    const page = await s.req('/calling/my?tab=dep&all=1');
    return s.post(`/transfers/customer/${await idOf(u)}`, { language: 'Tamil', ...extra }, csrf(page.text));
  };

  console.log('--- no language caller yet');
  let r = await send(sn, 'tr_a');
  check('nothing moves while no language caller is set',
    (await db.value("SELECT assigned_to FROM customers WHERE username = 'tr_a'")) === nidhi.id);

  console.log('--- the Admin picks the language caller');
  let page = await sa.req('/transfers');
  check('Transfers page opens for the Admin', page.status === 200 && page.text.includes('Language caller'));
  r = await sa.post('/transfers/target', { user_id: ziyad.id }, csrf(page.text));
  check('language caller saved', r.status === 302 && Number(await db.value("SELECT value #>> '{}' FROM settings WHERE key = 'transfer_target_id'")) === ziyad.id);

  console.log('--- a caller sends a customer');
  page = await sn.req('/calling/my?tab=dep&all=1');
  check('the button shows on My Calls', page.text.includes('Send to T Ziyad'));
  r = await send(sn, 'tr_a', { note: 'speaks only Tamil' });
  check('Nidhi sends tr_a', r.status === 302 && r.location === '/calling/my', `${r.status} ${r.location}`);
  const a = await db.row("SELECT assigned_to, next_touch_on, transfer_on FROM customers WHERE username = 'tr_a'");
  check('  moved to Ziyad at once', a.assigned_to === ziyad.id);
  check('  due from tomorrow, not today', a.transfer_on === tomorrow && a.next_touch_on >= tomorrow, JSON.stringify(a));
  const t = await db.row("SELECT * FROM customer_transfers WHERE username = 'tr_a'");
  check('  history keeps who, to whom, language, note and dates',
    t && t.from_user_id === nidhi.id && t.to_user_id === ziyad.id && t.language === 'Tamil' && t.note === 'speaks only Tamil'
    && t.transferred_on === today && t.effective_on === tomorrow && t.from_name === 'T Nidhi' && t.to_name === 'T Ziyad');

  console.log('--- the lists');
  r = await sn.req('/calling/my?tab=dep&all=1');
  check("gone from Nidhi's list", !r.text.includes('<strong>tr_a</strong>'));
  r = await sz.req('/calling/my?tab=dep');
  const inCallList = (html, u) => html.includes(`<td class="who">`) && new RegExp(`<td class="who">[\\s\\S]{0,200}?<strong>${u}</strong>`).test(html);
  check("not in Ziyad's list today (only under 'coming up')", !inCallList(r.text, 'tr_a') && r.text.includes('<strong>tr_a</strong>'));
  r = await sz.req('/calling/my?tab=dep&all=1');
  check("in Ziyad's full list (scheduled)", r.text.includes('<strong>tr_a</strong>'));
  await CAD.refreshAll();
  check('a cadence refresh does not bring it back to today',
    (await db.value("SELECT next_touch_on >= transfer_on FROM customers WHERE username = 'tr_a'")) === true);
  await db.query("UPDATE customers SET transfer_on = CURRENT_DATE - 1, next_touch_on = CURRENT_DATE - 1 WHERE username = 'tr_a'");
  r = await sz.req('/calling/my?tab=dep');
  check("tomorrow (simulated): in Ziyad's calling list", inCallList(r.text, 'tr_a'));

  console.log('--- who may transfer');
  r = await send(so, 'tr_b');
  check("a caller cannot send someone else's customer", (await db.value("SELECT assigned_to FROM customers WHERE username = 'tr_b'")) === nidhi.id);
  r = await send(sp, 'tr_b');
  check('a role without the permission is refused', r.status === 403 && (await db.value("SELECT assigned_to FROM customers WHERE username = 'tr_b'")) === nidhi.id, String(r.status));
  r = await send(so, 'tr_c');
  check('every caller can transfer, not only Nidhi', (await db.value("SELECT assigned_to FROM customers WHERE username = 'tr_c'")) === ziyad.id);
  r = await send(sz, 'tr_c');
  check('Ziyad cannot send to himself', (await db.value('SELECT COUNT(*)::int FROM customer_transfers WHERE username = $1', ['tr_c'])) === 1);
  r = await send(sn, 'tr_a');
  check('a customer that already moved cannot be sent again', (await db.value('SELECT COUNT(*)::int FROM customer_transfers WHERE username = $1', ['tr_a'])) === 1);

  console.log('--- VIP tier access');
  r = await send(sn, 'tr_vip');
  check('a VIP customer stays when Ziyad has no VIP access',
    (await db.value("SELECT assigned_to FROM customers WHERE username = 'tr_vip'")) === nidhi.id
    && (await db.value("SELECT COUNT(*)::int FROM customer_transfers WHERE username = 'tr_vip'")) === 0);

  console.log('--- the Admin history');
  page = await sa.req(`/transfers?from=${today}&to=${today}`);
  check('shows tr_a and tr_c with sender and receiver', page.text.includes('tr_a') && page.text.includes('tr_c') && page.text.includes('T Nidhi') && page.text.includes('T Other'));
  page = await sa.req(`/transfers?from=${today}&to=${today}&by=${other.id}`);
  check('filter by sender', page.text.includes('tr_c') && !page.text.includes('>tr_a<'));
  r = await sn.req('/transfers');
  check('a caller cannot open the history', r.status === 403, String(r.status));

  await cleanup();
  await db.query("DELETE FROM settings WHERE key = 'transfer_target_id'");
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
