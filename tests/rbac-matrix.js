'use strict';

/* Every permission against every address, and against every screen.

   1. Completeness: every route in the app has a rule in lib/policy.js.
   2. API: for each permission on its own (plus what it needs), call every
      protected address — only the ones that permission opens may get through.
   3. Screens: for each permission, no page may show a button or form the
      server would refuse; and the button must appear once the permission is held.

   It changes and deletes data, so it runs ONLY on a throwaway database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/rbac-matrix.js */

process.env.PORT = process.env.PORT || '3987';
require('dotenv').config();

if (!/\/dp7_(t|e2e|test)[a-z0-9_]*(\?|$)/i.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: point DATABASE_URL at a throwaway test database (dp7_t…).');
  process.exit(2);
}

const fs = require('fs');
const path = require('path');
const BASE = `http://127.0.0.1:${process.env.PORT}`;
const DENIED = 'Your role does not allow this.';

function session() {
  const jar = new Map();
  const req = async (url, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + url, { ...opts, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  };
  const post = (url, fields, token) => {
    const body = new URLSearchParams({ csrf_token: token || '' });
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => body.append(k, x));
    return req(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  };
  return { req, post };
}
const csrf = (html) => (html.match(/name="csrf_token" value="([^"]+)"/) || [])[1];

const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};
const some = (list) => list.slice(0, 8).join(' | ') + (list.length > 8 ? ` …+${list.length - 8}` : '');

const SAMPLE = { ':slug': ['vip', 'premium', 'high-value'], ':kind': ['customers', 'deposits'] };
function samples(p) {
  for (const [token, values] of Object.entries(SAMPLE)) {
    if (p.includes(token)) return values.flatMap((v) => samples(p.replace(token, v)));
  }
  return [p.replace(/:[a-zA-Z]+/g, '999999') || '/'];
}

/** Every [method, address] the app really has, read from the routers. */
function appRoutes() {
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const out = [];
  for (const m of server.matchAll(/app\.use\('([^']+)',\s*require\('\.\/routes\/([^']+)'\)(\.[a-z]+)?\)/g)) {
    const [, mount, file, member] = m;
    if (file === 'telecmi-webhook' || file === 'wa-cloud-webhook') continue; // their own secret address, no session
    let router = require(`../src/routes/${file}`);
    if (member) router = router[member.slice(1)];
    for (const layer of router.stack) {
      if (!layer.route) continue;
      for (const p of [].concat(layer.route.path)) {
        const full = (mount.replace(/\/$/, '') + (p === '/' ? '' : p)) || '/';
        for (const method of Object.keys(layer.route.methods)) {
          for (const s of samples(full)) out.push([method.toUpperCase(), s]);
        }
      }
    }
  }
  return out;
}

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 3500));
  const db = require('../src/db');
  const rbac = require('../src/lib/rbac');
  const policy = require('../src/lib/policy');
  const bcrypt = require('bcryptjs');

  console.log('--- 1. completeness');
  const routes = appRoutes();
  const unlisted = routes.filter(([m, p]) => !policy.lookup(m, p)).map((r) => r.join(' '));
  check(`all ${routes.length} routes have a permission rule`, routes.length > 100 && !unlisted.length, unlisted.length ? some(unlisted) : '');
  const unknown = policy.RULES.flatMap((r) => [].concat(r[2] || [])).filter((k) => !rbac.KEYS.includes(k));
  check('every rule names a permission that exists in the catalog', !unknown.length, some(unknown));
  const inRules = new Set(policy.RULES.flatMap((r) => [].concat(r[2] || [])));
  const sectionKeys = ['users', 'settings', 'backup', 'withdrawals'];
  const INSIDE = ['dashboard', 'dashboard.queue', 'dashboard.vip', 'dashboard.totals', 'dashboard.cohorts', 'dashboard.trend', 'dashboard.followup_types', 'dashboard.top_clients', 'dashboard.followups', 'customers.all', 'vip.all', 'remarks.fake_delete', 'whatsapp.optouts', 'whatsapp.all']; // checked inside routes and screens
  const unused = rbac.KEYS.filter((k) => !inRules.has(k) && !sectionKeys.includes(k) && !INSIDE.includes(k));
  check('every permission in the catalog guards something', !unused.length, some(unused));
  check('an address nobody listed is not open', policy.lookup('POST', '/customers/export-everything/now') === null);

  // ---------------- fixtures
  const hash = await bcrypt.hash('test1234', 10);
  await db.query("INSERT INTO roles (key, name, takes_customers) VALUES ('mx_role', 'mx role', TRUE) ON CONFLICT (key) DO NOTHING");
  const me = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, require_approval)
     VALUES ('mx user', 'mx_user', $1, 'mx_role', FALSE) RETURNING id`, [hash]);
  await db.query(
    "INSERT INTO users (name, login_id, password_hash, role, require_approval) VALUES ('mx trusted', 'mx_trusted', $1, 'admin', FALSE)", [hash]);
  const setPerms = async (keys) => {
    await db.query("UPDATE roles SET permissions = $1 WHERE key = 'mx_role'", [keys]);
    rbac.invalidate();
  };

  const anon = session();
  const s = session();
  await s.post('/login', { login_id: 'mx_user', password: 'test1234' }, csrf((await anon.req('/login')).text)).catch(() => null);
  let page = await s.req('/login');
  await s.post('/login', { login_id: 'mx_user', password: 'test1234' }, csrf(page.text));
  const token = csrf((await s.req('/security')).text);
  check('test user signed in', Boolean(token) && (await s.req('/me/permissions')).status === 200);

  // The closure a single permission needs in order to count.
  const closure = (key) => {
    const set = new Set([key]);
    for (let again = true; again;) {
      again = false;
      for (const k of [...set]) {
        const p = rbac.PERMISSIONS.find((x) => x.key === k);
        const need = [...(p.needs || []), ...(p.needsAny && !p.needsAny.some((n) => set.has(n)) ? [p.needsAny[0]] : [])];
        for (const n of need) if (!set.has(n)) { set.add(n); again = true; }
      }
    }
    return [...set];
  };

  // ---------------- 2. API matrix
  console.log('--- 2. server: every permission against every protected address');
  const targets = policy.RULES.filter((r) => r[2]).flatMap(([method, p, need]) =>
    samples(p).map((url) => ({ method, url, need: [].concat(need) })));
  for (const url of ['/users', '/settings', '/settings/calling', '/backup']) {
    targets.push({ method: 'GET', url, need: ['(super admin)'] });
  }
  for (const url of ['/users/create', '/users/999999/update', '/users/999999/delete', '/settings/roles', '/settings/roles/mx_role', '/backup/delete-day']) {
    targets.push({ method: 'POST', url, need: ['(super admin)'] });
  }
  const call = (t) => (t.method === 'GET' ? s.req(t.url) : s.post(t.url, {}, token));

  await setPerms([]);
  let wrong = [];
  for (const t of targets) {
    const r = await call(t);
    if (!(r.status === 403 && r.text.includes(DENIED))) wrong.push(`${t.method} ${t.url} → ${r.status}`);
  }
  check(`a role with nothing is refused on all ${targets.length} addresses`, !wrong.length, some(wrong));

  let requests = 0;
  const leaks = []; const blocked = []; const disagreements = [];
  for (const key of rbac.GRANTABLE) {
    const held = closure(key);
    await setPerms(held);
    for (const t of targets) {
      const r = await call(t);
      requests += 1;
      const allowed = t.need.some((k) => held.includes(k));
      const refusedByPolicy = r.status === 403 && r.text.includes(DENIED);
      if (!allowed && !refusedByPolicy) leaks.push(`[${key}] ${t.method} ${t.url} → ${r.status}`);
      if (allowed && refusedByPolicy) blocked.push(`[${key}] ${t.method} ${t.url}`);
      // The route's own guard must not contradict the policy.
      if (allowed && r.status === 403 && /has no access to the/.test(r.text)) disagreements.push(`[${key}] ${t.method} ${t.url}`);
    }
  }
  check(`no permission opens anything it should not (${requests} requests)`, !leaks.length, some(leaks));
  check('each permission opens what it should', !blocked.length, some(blocked));
  check('route guards agree with the policy', !disagreements.length, some(disagreements));

  // Dependencies: an action without its page does nothing.
  await setPerms(['customers.delete']);
  check('"Delete customers" without the page and "all customers" does nothing',
    (await s.post('/customers/999999/delete', {}, token)).text.includes(DENIED));
  await setPerms(['customers', 'customers.delete']);
  check('  nor with the page alone (it needs "see ALL customers")',
    (await s.post('/customers/999999/delete', {}, token)).text.includes(DENIED));

  // ---------------- data for the screens and the data-level checks
  const cust = async (u, vip, assignee) => {
    const row = await db.row(
      "INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count) VALUES ($1,'9876500000','inactive','normal',$2,30) RETURNING id", [u, assignee]);
    if (vip !== 'normal') await db.query('UPDATE customers SET vip_category = $2 WHERE id = $1', [row.id, vip]);
    return row.id;
  };
  await setPerms(['vip_customers']);
  const own = await cust('mx_own', 'normal', me.id);
  const hidden = await cust('mx_hidden_vip', 'premium_vip', null);
  await cust('mx_fresh', 'normal', null);
  await db.query("UPDATE customers SET first_deposit = CURRENT_DATE, created_at = NOW() WHERE username = 'mx_fresh'").catch(() => null);
  await db.query("INSERT INTO followups (username, action_type, action_date, follow_up_on, caller_id, created_by) VALUES ('mx_own', 'Interested', CURRENT_DATE, CURRENT_DATE, $1, $1)", [me.id]);
  // The Transfer button needs a language caller who is not the test user.
  await db.query(`INSERT INTO settings (key, value) VALUES ('transfer_target_id', to_jsonb((SELECT id FROM users WHERE login_id = 'admin')))
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  // A wrong number to correct and a blacklisted customer, so those pages have rows (and buttons).
  await cust('mx_wrongnum', 'normal', me.id);
  await db.query("INSERT INTO followups (username, action_type, action_date, caller_id, created_by) VALUES ('mx_wrongnum', 'Wrong Number', CURRENT_DATE, $1, $1)", [me.id]);
  await cust('mx_black', 'normal', null);
  await db.query("UPDATE customers SET blacklisted_at = NOW() WHERE username = 'mx_black'");
  await db.query("INSERT INTO login_requests (user_id, login_id, name, role, status) SELECT id, login_id, name, role, 'pending' FROM users WHERE login_id = 'mx_trusted'")
    .catch((e) => console.log('  (no pending login fixture:', e.message, ')'));
  await db.query("INSERT INTO whatsapp_sessions (label, status) VALUES ('mx number', 'disconnected'), ('mx linked', 'connected')")
    .catch((e) => console.log('  (no WhatsApp fixture:', e.message, ')'));
  await db.query("INSERT INTO whatsapp_templates (name, language, body) VALUES ('mx_tpl', 'en', 'Hello')")
    .catch((e) => console.log('  (no template fixture:', e.message, ')'));
  await db.query("INSERT INTO whatsapp_opt_outs (number, source) VALUES ('919876511111', 'manual')")
    .catch((e) => console.log('  (no opt-out fixture:', e.message, ')'));

  // ---------------- data-level checks
  console.log('--- hidden VIP customers and the "Fake" remark');
  const manage = ['customers', 'customers.all', 'customers.assign', 'customers.flag', 'customers.delete'];
  await setPerms(manage);
  const exists = async (id) => Boolean(await db.value('SELECT 1 FROM customers WHERE id = $1', [id]));
  await s.post(`/customers/${hidden}/delete`, {}, token);
  check('delete cannot reach a VIP customer this role may not see', await exists(hidden));
  await s.post('/customers/delete-selected', { confirm: 'DELETE', username: 'mx_hidden_vip' }, token);
  check('  nor "delete selected"', await exists(hidden));
  await s.post(`/customers/${hidden}/flags`, { do_not_contact: '1' }, token);
  check('  nor Do Not Contact', (await db.value('SELECT do_not_contact FROM customers WHERE id = $1', [hidden])) === false);
  await s.post('/customers/assign', { username: 'mx_hidden_vip', caller_id: String(me.id) }, token);
  await s.post('/customers/assign', { assign_filter: '1', f_q: 'mx_hidden', caller_id: String(me.id) }, token);
  check('  nor assignment (selected or whole filter)', (await db.value('SELECT assigned_to FROM customers WHERE id = $1', [hidden])) === null);

  await setPerms(['mycalls', 'remarks.add', 'customers', 'followups']);
  let r = await s.post('/calling/remark', { username: 'mx_own', action_type: 'Fake' }, token);
  check('"Fake" is refused without its permission (My Calls)', r.status === 403 && await exists(own));
  r = await s.post('/followups', { username: 'mx_own', action_type: 'Fake' }, token);
  check('  and from the Add Follow-up pop-up', r.status === 403 && await exists(own));
  check('  and it is not offered on screen', !/<option value="Fake"/.test((await s.req('/calling/my?all=1&full=1')).text + (await s.req('/customers/mx_own')).text));

  // ---------------- 3. screens
  console.log('--- 3. screens: no button the server would refuse');
  const pagesFor = ['/', '/customers', '/customers/mx_own', '/new-clients', '/calling', '/calling/my?all=1&full=1', '/calling/due', '/calls',
    '/vip/vip', '/vip/premium', '/vip/high-value', '/office', '/upload', '/add-data', '/reports', '/reports/level', '/reports/daily', '/hr',
    '/blacklist', '/wrong-numbers', '/remark-downloads', '/performance', '/finance', '/finance/monthly', '/withdrawals',
    '/whatsapp', '/whatsapp/history', '/whatsapp/report', '/whatsapp/numbers', '/whatsapp/templates', '/whatsapp/customer/mx_own',
    '/approvals', '/daily', '/transfers', '/followups', '/assign?days=365', '/cadence', '/callers'];
  const MARKERS = [
    [/data-dial="/, 'calls.dial'],
    [/data-wa[ >]/, 'whatsapp.send'],
    [/onclick="openRemark\(/, 'remarks.add'],
    [/data-open="numNew"/, 'wa_numbers.add'],
    [/data-open="num\d+"/, 'wa_numbers.edit'],
    [/data-open="tplNew"/, 'whatsapp.templates.save'],
  ];
  const buttonsOn = (html) => {
    const found = [];
    for (const f of html.matchAll(/<form\b[^>]*>/g)) {
      const tag = f[0];
      if (!/method="post"/i.test(tag)) continue;
      const action = (tag.match(/action="([^"]*)"/) || [])[1];
      if (action) found.push(action);
    }
    for (const f of html.matchAll(/formaction="([^"]+)"/g)) found.push(f[1]);
    return found.map((a) => a.split('?')[0].replace(/&amp;/g, '&'));
  };
  const allows = (held, method, url) => {
    const found = policy.lookup(method, url);
    if (found === 'public' || found === 'self') return true;
    return Boolean(found && (!found.need || found.need.some((k) => held.includes(k))));
  };
  // Every link to a page of this app must be one this person can open.
  const linksOn = (html) => [...html.matchAll(/<a\b[^>]*?\shref="(\/[^"]*)"/g)]
    .map((m) => m[1].replace(/&amp;/g, '&').split(/[?#]/)[0]);
  const crawl = async (held) => {
    await setPerms(held);
    const bad = []; const seen = new Set(); const errors = [];
    for (const url of pagesFor) {
      const res = await s.req(url);
      if (res.status >= 500) errors.push(`${url} → ${res.status}`);
      if (res.status !== 200) continue;
      for (const action of buttonsOn(res.text)) {
        const found = policy.lookup('POST', action);
        if (!allows(held, 'POST', action)) bad.push(`${url} shows ${action}`);
        else if (found && found.need) found.need.forEach((k) => seen.add(k));
      }
      for (const href of linksOn(res.text)) {
        if (!allows(held, 'GET', href)) bad.push(`${url} links to ${href.replace(/mx_\w+/, ':name')}`);
      }
      for (const [re, key] of MARKERS) {
        if (!re.test(res.text)) continue;
        seen.add(key);
        if (!held.includes(key)) bad.push(`${url} shows ${key} button`);
      }
    }
    return { bad, seen, errors };
  };

  const views = rbac.GRANTABLE.filter((k) => { const p = rbac.PERMISSIONS.find((x) => x.key === k); return p.page === k; });
  const viewOnly = await crawl(views);
  check(`every page opened with "View" only shows no action button (${views.length} pages)`, !viewOnly.bad.length && !viewOnly.errors.length, some([...viewOnly.bad, ...viewOnly.errors]));

  const alone = [];
  for (const view of views) {
    const got = await crawl([view]);
    alone.push(...got.bad, ...got.errors);
  }
  const uniq = [...new Set(alone)];
  fs.writeFileSync(path.join(require('os').tmpdir(), 'rbac-links.txt'), uniq.join('\n'));
  check('a role with a single page sees no link or button leading elsewhere it cannot go', !uniq.length, some(uniq));

  console.log('--- dashboard sections');
  const boxes = { queue: "Today&#39;s calling queue", vip: 'VIP customers (by count)', totals: 'Total clients', cohorts: 'Retention by habit group',
    trend: 'Activity trend', followup_types: 'Follow-up types', top_clients: 'Top clients', followups: 'Recent follow-ups' };
  const heading = (html, text) => html.includes(text) || html.includes(text.replace('&#39;', "'"));
  const wrongBoxes = [];
  for (const key of [null, ...Object.keys(boxes)]) {
    await setPerms(key ? ['dashboard', `dashboard.${key}`] : ['dashboard']);
    const html = (await s.req('/')).text;
    for (const [other, text] of Object.entries(boxes)) {
      if (heading(html, text) !== (other === key)) wrongBoxes.push(`[${key || 'none'}] ${other} ${other === key ? 'missing' : 'shown'}`);
    }
    if (key !== 'top_clients' && key !== 'followups' && html.includes('mx_own')) wrongBoxes.push(`[${key || 'none'}] customer name sent`);
  }
  check('each dashboard box shows only with its own permission (and its data is not sent otherwise)', !wrongBoxes.length, some(wrongBoxes));

  const badAll = []; const errorsAll = []; const missing = [];
  const actions = rbac.GRANTABLE.filter((k) => !views.includes(k) && !['customers.all', 'vip.all', 'whatsapp.all'].includes(k));
  // Buttons that only exist after a preview step, or have no button of their own.
  const NO_BUTTON_AT_REST = ['remarks.fake_delete', 'whatsapp.optouts'];
  for (const key of actions) {
    const held = [...new Set([...views, ...closure(key)])];
    const got = await crawl(held);
    badAll.push(...got.bad.map((x) => `[${key}] ${x}`));
    errorsAll.push(...got.errors);
    if (!got.seen.has(key) && !NO_BUTTON_AT_REST.includes(key) && !key.startsWith('dashboard.')) missing.push(key);
  }
  check(`each of ${actions.length} actions: no page shows a button it should not`, !badAll.length, some(badAll));
  check('  and its own button appears when the permission is given', !missing.length, some(missing));
  const everything = await crawl(rbac.GRANTABLE);
  check('with every permission, all pages render without errors', !everything.errors.length && !errorsAll.length && !everything.bad.length, some([...everything.errors, ...errorsAll, ...everything.bad]));

  // ---------------- /me/permissions mirrors the same decisions
  await setPerms(['customers', 'customers.all', 'customers.flag']);
  const mine = JSON.parse((await s.req('/me/permissions')).text);
  const cpage = mine.modules.find((m) => m.key === 'retention').pages.find((p) => p.key === 'customers');
  check('/me/permissions gives module → page → action', cpage.view === true && cpage.actions['customers.flag'] === true
    && cpage.actions['customers.delete'] === false && cpage.actions['customers.sync'] === false);

  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await db.pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('✗ crashed:', e);
  process.exit(2);
});
