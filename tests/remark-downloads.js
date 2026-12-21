'use strict';

/* Remark Downloads: one Excel per remark, behind the remark_downloads permission.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/remark-downloads.js */

process.env.PORT = process.env.PORT || '3995';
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
  return { req, post, jar };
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

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const ExcelJS = require('exceljs');
  const cleanup = async () => {
    await db.query("DELETE FROM remark_events WHERE username LIKE 'rd\\_%'");
    await db.query("DELETE FROM customers WHERE username LIKE 'rd\\_%'");
    await db.query("DELETE FROM users WHERE login_id LIKE 't_rd_%'");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const caller = await mk('T RD Caller', 't_rd_caller', ['mycalls']);
  const granted = await mk('T RD Granted', 't_rd_granted', ['remark_downloads']);

  const cust = (u, mobile, vip) => db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, vip_category, deposit_count, deposit_amount)
     VALUES ($1, $2, 'inactive', $3, $4, 5, 5000)`, [u, mobile, vip ? null : caller.id, vip || 'normal']);
  const ev = (u, type, day, note) => db.query(
    `INSERT INTO remark_events (caller_id, username, action_type, action_date, note, created_at)
     VALUES ($1, $2, $3, $4::date, $5, $4::date + TIME '10:00')`, [caller.id, u, type, day, note || '']);
  await cust('rd_dnc', '9000000001');
  await cust('rd_wrong', '9000000002');
  await cust('rd_fake', '9000000003');
  await cust('rd_ni', '9000000004');
  await cust('rd_changed', '9000000005');
  await cust('rd_vip', '9000000006', 'vip');
  await ev('rd_dnc', 'Do Not Contact', '2026-12-01', 'asked us to stop');
  await ev('rd_wrong', 'Wrong Number', '2026-12-02');
  await ev('rd_fake', 'Fake', '2026-12-03');
  await ev('rd_ni', 'Not Interested', '2026-12-04');
  await ev('rd_changed', 'Not Interested', '2026-12-01');
  await ev('rd_changed', 'Interested', '2026-12-05'); // latest is no longer Not Interested
  await ev('rd_vip', 'Not Interested', '2026-12-06');

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sc = await login('t_rd_caller', 'test1234');
  const sg = await login('t_rd_granted', 'test1234');
  check('sessions open', sa.ok && sc.ok && sg.ok);

  const page = await sa.req('/remark-downloads?list=do-not-contact');
  check('Super Admin opens the Download tab with the four lists', page.status === 200 && ['do-not-contact', 'wrong-number', 'fake-client', 'not-interested'].every((x) => page.text.includes('list=' + x)));
  check('The preview shows that list only', page.text.includes('rd_dnc') && !page.text.includes('rd_wrong') && !page.text.includes('rd_ni'));
  check('The download button is on the page', page.text.includes('/remark-downloads/file/do-not-contact'));
  const prev = await sa.req('/remark-downloads?list=not-interested&from=2026-12-06&to=2026-12-06');
  check('The preview follows the date range', prev.text.includes('rd_vip') && !prev.text.includes('rd_ni<'), prev.status);
  const rpt = await sa.req('/followups');
  check('The Remarks page has a Download tab', rpt.status === 200 && rpt.text.includes('href="/remark-downloads"'));
  check('No separate item in the left menu', !/class="nav-item[^"]*" href="\/remark-downloads"/.test(page.text));
  const cp = await sc.req('/remark-downloads');
  check('A caller is refused (page)', cp.status === 403);
  check('A caller is refused (file)', (await sc.req('/remark-downloads/file/fake-client')).status === 403);
  check('A caller has no Download tab', !/href="\/remark-downloads"/.test((await sc.req('/calling/my')).text));
  const gp = await sg.req('/remark-downloads');
  check('Ticking the permission opens it for someone else', gp.status === 200);

  const read = async (s, slug, qs = '') => {
    const res = await fetch(`${BASE}/remark-downloads/file/${slug}${qs}`, { headers: { cookie: [...s.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
    const buf = Buffer.from(await res.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    if (res.status === 200) await wb.xlsx.load(buf);
    const ws = wb.worksheets[0];
    const rows = ws ? ws.getSheetValues().slice(2).map((r) => r.slice(1)) : [];
    return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), header: ws ? ws.getRow(1).values.slice(1) : [], rows };
  };
  const names = (x) => x.rows.map((r) => r[0]).filter((n) => String(n).startsWith('rd_')).sort();

  const dnc = await read(sa, 'do-not-contact');
  check('Do Not Contact file is an Excel with only that remark', dnc.status === 200 && /spreadsheetml/.test(dnc.type) && /attachment/.test(dnc.name) && names(dnc).join() === 'rd_dnc', names(dnc).join());
  check('It carries the full mobile and the note', dnc.rows.some((r) => r[0] === 'rd_dnc' && String(r[1]) === '9000000001' && r[5] === 'asked us to stop'));
  check('Super Admin file has the deposit amount column', dnc.header.includes('Deposit amount'));
  const wn = await read(sa, 'wrong-number');
  check('Wrong Number file', names(wn).join() === 'rd_wrong');
  const fk = await read(sa, 'fake-client');
  check('Fake Client file', names(fk).join() === 'rd_fake');
  const ni = await read(sa, 'not-interested');
  check('Not Interested file uses the latest remark only (rd_changed is out)', names(ni).join() === 'rd_ni,rd_vip', names(ni).join());
  const ranged = await read(sa, 'not-interested', '?from=2026-12-06&to=2026-12-06');
  check('Date range narrows the file', names(ranged).join() === 'rd_vip', names(ranged).join());
  check('Unknown list is a 404', (await read(sa, 'nothing')).status === 404);

  const gni = await read(sg, 'not-interested');
  check('Granted user: VIP customer is left out (tier wall), no deposit amounts', gni.status === 200 && names(gni).join() === 'rd_ni' && !gni.header.includes('Deposit amount'), names(gni).join());
  check('Every download is in the audit log', (await db.value("SELECT COUNT(*)::int FROM audit_log WHERE action = 'remark_download'")) >= 5);

  await db.query("DELETE FROM audit_log WHERE action = 'remark_download'");
  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `\n${failed} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
