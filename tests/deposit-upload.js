'use strict';

/* Deposit upload, end to end. Generates 12 fake deposit files (₹20,450 each,
   one customer with 5 deposits on the day) and pushes each through Add Data:
   preview, save, and the Dashboard total for that day.

   Covers: other header names, title rows, no header (refused), no / masked
   mobile, a "Deposit Count" column before Amount, text and formula amounts,
   a Total row, the same file twice (refused) and the same deposits in a
   re-saved file (needs an explicit tick). Optionally also the real file:
   DEPOSIT_FILE=/path/to/file.xlsx

   Run on an EMPTY test database:
   DATABASE_URL=.../dp7_test npm run migrate && DATABASE_URL=.../dp7_test node tests/deposit-upload.js */

process.env.PORT = process.env.PORT || '3990';
require('dotenv').config();
const ROOT = require('path').join(__dirname, '..');
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const OUT = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'dp7-deposit-test-'));
fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- fake data
// u1 deposits 5 times on the day — the case that used to lose 4 of 5.
const base = (d) => [
  ['e2e_u1', 500, d, '9876500001'], ['e2e_u1', 500, d, '9876500001'], ['e2e_u1', 1000, d, '9876500001'],
  ['e2e_u1', 2000, d, '9876500001'], ['e2e_u1', 250, d, '9876500001'],
  ['e2e_u2', 3000, d, '9876500002'], ['e2e_u2', 1500, d, '9876500002'], ['e2e_u2', 700, d, '9876500002'],
  ['e2e_u3', 10000, d, '9876500003'],
  ['e2e_u4', 400, d, '9876500004'], ['e2e_u4', 600, d, '9876500004'],
];
const sum = (rows, i = 1) => rows.reduce((a, r) => a + Number(r[i]), 0); // 20,450 per day

async function xlsx(name, rows, opts = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Deposits');
  for (const r of opts.above || []) ws.addRow(r);
  if (opts.header) ws.addRow(opts.header);
  for (const r of rows) ws.addRow(r);
  if (opts.formula) {
    // amounts as formulas with cached results, like the client's XLOOKUP mobiles
    const start = (opts.above || []).length + (opts.header ? 2 : 1);
    rows.forEach((r, i) => { ws.getCell(start + i, 2).value = { formula: `${r[1]}*1`, result: r[1] }; });
  }
  for (const r of opts.below || []) ws.addRow(r);
  const file = path.join(OUT, name);
  await wb.xlsx.writeFile(file);
  return file;
}

const H = ['username', 'amount', 'deposit date', 'mobile'];
const day = (n) => `2026-11-${String(n).padStart(2, '0')}`;
const dmy = (iso) => iso.split('-').reverse().join('/');

async function scenarios() {
  const S = [];
  let d;
  d = day(17); S.push({ id: 'S1', what: 'Standard headers, 5 deposits by one user', date: d, truth: sum(base(d)),
    file: await xlsx('S1-standard.xlsx', base(dmy(d)).map((r) => r), { header: H }) });
  d = day(18); S.push({ id: 'S2', what: 'Other header names (User ID / Deposit Amount / Date / Mobile No)', date: d, truth: sum(base(d)),
    file: await xlsx('S2-renamed.xlsx', base(dmy(d)), { header: ['User ID', 'Deposit Amount', 'Date', 'Mobile No'] }) });
  d = day(19); S.push({ id: 'S3', what: 'Title rows above the header', date: d, truth: sum(base(d)),
    file: await xlsx('S3-title-rows.xlsx', base(dmy(d)), { above: [['DP7 deposits report'], ['Generated 30/11/2026']], header: H }) });
  d = day(20); S.push({ id: 'S4', what: 'No header row at all', date: d, truth: sum(base(d)),
    file: await xlsx('S4-no-header.xlsx', base(dmy(d))) });
  d = day(21); S.push({ id: 'S5', what: 'No mobile column', date: d, truth: sum(base(d)),
    file: await xlsx('S5-no-mobile.xlsx', base(dmy(d)).map((r) => r.slice(0, 3)), { header: ['username', 'amount', 'deposit date'] }) });
  d = day(22); S.push({ id: 'S6', what: 'Masked mobiles (+919****0001)', date: d, truth: sum(base(d)),
    file: await xlsx('S6-masked.xlsx', base(dmy(d)).map((r) => [r[0], r[1], r[2], '+919****' + r[3].slice(-4)]), { header: H }) });
  d = day(23); S.push({ id: 'S7', what: '"Deposit Count" column before "Amount"', date: d, truth: sum(base(d)),
    file: await xlsx('S7-count-first.xlsx', base(dmy(d)).map((r) => [r[0], 1, r[1], r[2], r[3]]), { header: ['username', 'deposit count', 'amount', 'deposit date', 'mobile'] }) });
  d = day(24); S.push({ id: 'S8', what: 'Amounts as text "₹1,500" / "Rs. 2,000"', date: d, truth: sum(base(d)),
    file: await xlsx('S8-text-amounts.xlsx', base(dmy(d)).map((r, i) => [r[0], (i % 2 ? 'Rs. ' : '₹') + Number(r[1]).toLocaleString('en-IN'), r[2], r[3]]), { header: H }) });
  d = day(25); S.push({ id: 'S9', what: 'Amounts are formulas', date: d, truth: sum(base(d)),
    file: await xlsx('S9-formulas.xlsx', base(dmy(d)), { header: H, formula: true }) });
  d = day(26); S.push({ id: 'S10', what: 'A "Total" row at the bottom', date: d, truth: sum(base(d)),
    file: await xlsx('S10-total-row.xlsx', base(dmy(d)), { header: H, below: [['Total', sum(base(d)), '', '']] }) });
  d = day(27); const f11 = await xlsx('S11-first.xlsx', base(dmy(d)), { header: H });
  S.push({ id: 'S11', what: 'Same file uploaded twice', date: d, truth: sum(base(d)), file: f11, twice: f11 });
  d = day(28); const f12 = await xlsx('S12-a.xlsx', base(dmy(d)), { header: H });
  const f12b = await xlsx('S12-b-resaved.xlsx', base(dmy(d)), { header: ['Username', 'Amount', 'Deposit Date', 'Mobile'] });
  S.push({ id: 'S12', what: 'Same deposits, re-saved as a different file', date: d, truth: sum(base(d)), file: f12, twice: f12b });
  return S;
}

// ---------------------------------------------------------------- http
const B = `http://127.0.0.1:${process.env.PORT}`;
const jar = new Map();
async function req(p, o = {}) {
  const h = { ...(o.headers || {}) };
  if (jar.size) h.cookie = [...jar].map(([k, v]) => k + '=' + v).join('; ');
  const x = await fetch(B + p, { ...o, headers: h, redirect: 'manual' });
  for (const c of x.headers.getSetCookie()) { const [pr] = c.split(';'); const i = pr.indexOf('='); jar.set(pr.slice(0, i), pr.slice(i + 1)); }
  return { status: x.status, text: await x.text() };
}
const tok = (h) => (h.match(/name="csrf_token" value="([^"]+)"/) || [])[1];
const strip = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&#8377;|&amp;/g, (m) => (m === '&amp;' ? '&' : '₹')).replace(/\s+/g, ' ');
const num = (s) => (s ? Number(String(s).replace(/[^\d.]/g, '')) : null);
const grab = (h, label) => num((strip(h).match(new RegExp(label + '\\s*₹?\\s*([\\d,]+(?:\\.\\d+)?)')) || [])[1]);

async function upload(file, dry, token, date) {
  const fd = new FormData();
  fd.append('csrf_token', token); fd.append('dry', dry ? '1' : '0'); fd.append('play_date', date);
  fd.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
  return req('/add-data', { method: 'POST', body: fd });
}

(async () => {
  const S = await scenarios();
  require(ROOT + '/src/server');
  await new Promise((r) => setTimeout(r, 3000));
  const db = require(ROOT + '/src/db');
  const p = await req('/login');
  await req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf_token: tok(p.text), login_id: process.env.SMOKE_LOGIN || 'admin', password: process.env.SMOKE_PASSWORD || process.env.SEED_ADMIN_PASSWORD || 'admin123' }).toString() });
  const token = tok((await req('/add-data')).text);
  if (!token) throw new Error('login failed');

  const rows = [];
  for (const s of S) {
    const pv = await upload(s.file, true, token, '2026-11-30');
    const sv = await upload(s.file, false, token, '2026-11-30');
    let again = null;
    if (s.twice) again = await upload(s.twice, false, token, '2026-11-30');
    const saved = await db.row('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS amt FROM deposits WHERE play_date = $1', [s.date]);
    const elsewhere = await db.value(
      `SELECT COALESCE(SUM(amount),0)::float8 FROM deposits WHERE play_date NOT BETWEEN '2026-11-17' AND '2026-11-28'`);
    rows.push({
      id: s.id, what: s.what, truth: s.truth,
      previewRows: grab(pv.text, 'Valid rows'), previewTotal: grab(pv.text, 'Total in file'),
      rejected: (strip(pv.text).match(/(\d+) lines skipped/) || [])[1] || 0,
      savedScreen: grab(sv.text, 'Saved to CRM'), dbRows: saved.n, dbTotal: saved.amt,
      again: again ? again.status : '', other: elsewhere,
      // A file with no header must be refused (nothing saved), not guessed.
      ok: s.id === 'S4' ? saved.amt === 0 && /No column names found/.test(pv.text) : saved.amt === s.truth,
    });
  }
  // ---- extra checks for the new preview
  const extra = [];
  const chk = (name, ok, x = '') => { extra.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${x ? ' — ' + x : ''}`); };
  // grouped preview: e2e_u1 has 5 deposits = 4,250 on day 17
  const pv1 = await upload(S[0].file, true, token, '2026-11-30');
  const t1 = strip(pv1.text);
  chk('Preview groups by customer: e2e_u1 → 5 deposits, ₹4,250', /e2e_u1 5 ₹4,250/.test(t1));
  chk('Preview shows the day: 4 customers, 11 deposits, ₹20,450 in file', /4 11 ₹20,450\.00/.test(t1));
  chk('Preview of an already-saved file warns', /already uploaded/i.test(t1));
  // S12-b again, now ticking "these are new" → saved (genuine second batch)
  const s12 = S.find((s) => s.id === 'S12');
  const pv12 = await upload(s12.twice, true, token, '2026-11-30');
  chk('Re-saved copy: preview warns 11 matching deposits', /11 deposits \(₹20,450\.00\) match/.test(strip(pv12.text)));
  // Save via the preview button (pending), with and without the tick
  const pend = (pv12.text.match(/name="pending" value="([0-9a-f]{40})"/) || [])[1];
  const form = (fields) => req('/add-data', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf_token: token, play_date: '2026-11-30', dry: '0', ...fields }).toString() });
  const noTick = await form({ pending: pend });
  chk('Save without the tick is refused', noTick.status === 409, String(noTick.status));
  // the tick refusal sets up a fresh pending file; use it
  const pend2 = (noTick.text.match(/name="pending" value="([0-9a-f]{40})"/) || [])[1];
  const tick = await form({ pending: pend2, confirm_overlap: '1' });
  const d28 = await db.value("SELECT SUM(amount)::float8 FROM deposits WHERE play_date = '2026-11-28'");
  chk('Save with the tick adds them (genuine second batch)', tick.status === 200 && d28 === 40900, `day total ${d28}`);

  // the client's real file, through preview → "Save these deposits"
  const real = process.env.DEPOSIT_FILE;
  if (real && fs.existsSync(real)) {
    const rp = await upload(real, true, token, '2026-11-30');
    const rt = strip(rp.text);
    chk('Real file preview: 641 deposits, ₹13,43,142', /230 641 ₹13,43,142\.00/.test(rt));
    chk('Real file preview: manishdp49 → 32 deposits, ₹56,500', /manishdp49 32 ₹56,500/i.test(rt));
    const rpend = (rp.text.match(/name="pending" value="([0-9a-f]{40})"/) || [])[1];
    const rs = await form({ pending: rpend });
    const r29 = await db.row("SELECT COUNT(*)::int AS n, SUM(amount)::float8 AS amt FROM deposits WHERE play_date = '2026-11-29'");
    chk('Real file saved via the preview button: 641 rows, ₹13,43,142', rs.status === 200 && r29.n === 641 && r29.amt === 1343142, JSON.stringify(r29));
    chk('Saved screen says CRM now ₹13,43,142 for 29 Nov', /₹13,43,142\.00/.test(strip(rs.text)) && /matches the file/.test(rs.text));
    const dashR = await require(ROOT + '/src/lib/reports').dashboardData();
    const t29 = (dashR.trend.find((t) => t.d === '2026-11-29') || {}).amount;
    chk('Dashboard for 29 Nov = ₹13,43,142', t29 === 1343142, String(t29));
    const cust = await db.row("SELECT deposit_count, deposit_amount::float8 AS amt FROM customers WHERE LOWER(username) = 'manishdp49'");
    chk('Customer page for manishdp49: 32 deposits, ₹56,500', cust && cust.deposit_count === 32 && cust.amt === 56500, JSON.stringify(cust));
  }
  console.log(`\nextra checks: ${extra.filter(Boolean).length}/${extra.length} passed`);

  // what the Dashboard adds up for each day
  const dash = await require(ROOT + '/src/lib/reports').dashboardData();
  const trend = new Map(dash.trend.map((t) => [t.d, t.amount]));
  for (const r of rows) r.dashboard = trend.get(S.find((s) => s.id === r.id).date) ?? 0;

  console.log('\nTRUE = real total of the deposits in the file (₹20,450 each). DB = saved. DASH = Dashboard for that day.\n');
  console.log(['id', 'case', 'TRUE', 'preview rows', 'preview total', 'rows rejected', 'saved (screen)', 'DB rows', 'DB total', 'DASH', '2nd upload', 'verdict'].join(' | '));
  for (const r of rows) {
    console.log([r.id, r.what, r.truth, r.previewRows, r.previewTotal, r.rejected, r.savedScreen, r.dbRows, r.dbTotal, r.dashboard, r.again, r.ok ? (r.id === 'S4' ? 'OK (refused)' : 'OK') : 'WRONG'].join(' | '));
  }
  console.log('\nsaved on dates outside the test days (should be 0):', rows[0].other);
  const failed = rows.filter((r) => !r.ok).length + extra.filter((ok) => !ok).length;
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  await db.pool.end();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
