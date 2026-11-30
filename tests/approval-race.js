'use strict';

/* Login approvals with two approvers (HR and Super Admin) acting at the same
   moment. Every case fires its requests in parallel, many times over, and
   checks that exactly one decision sticks and nothing extra gets through.

   Run: node tests/approval-race.js   (SMOKE_LOGIN / SMOKE_PASSWORD = a Super Admin) */

process.env.PORT = process.env.PORT || '3992';
require('dotenv').config();

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const ROUNDS = Number(process.env.RACE_ROUNDS || 15);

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
  s.token = csrf(page.text);
  const out = await s.post('/login', { login_id: id, password }, s.token);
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
  const bcrypt = require('bcryptjs');
  const hash = await bcrypt.hash('test1234', 10);

  const cleanup = () => db.query("DELETE FROM users WHERE login_id LIKE 'race\\_%'");
  await cleanup();
  const keep = await db.rows("SELECT key, value FROM settings WHERE key IN ('require_login_approval', 'login_approvers', 'approval_ttl_minutes')");
  await db.query(`INSERT INTO settings (key, value) VALUES ('require_login_approval', 'true'), ('login_approvers', '"both"'), ('approval_ttl_minutes', '5')
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  require('../src/settings').invalidate();

  const mk = (login, role) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $1, $2, $3, $4, $5) RETURNING id`,
    [login, hash, role, role === 'admin' ? ['mycalls'] : [], role === 'admin']);
  const hrUser = await mk('race_hr', 'hr');
  const staffUser = await mk('race_staff', 'admin');

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const hr = await login('race_hr', 'test1234');
  const saTok = csrf((await sa.req('/approvals')).text);
  const hrTok = csrf((await hr.req('/approvals')).text);
  check('HR and Super Admin both open Login Approvals', Boolean(saTok && hrTok));

  const newRequest = async () => {
    const w = await login('race_staff', 'test1234');
    const id = await db.value(
      "SELECT id FROM login_requests WHERE login_id = 'race_staff' AND status = 'pending' ORDER BY id DESC LIMIT 1");
    return { w, id: Number(id) };
  };
  const decisions = (id) => db.value(
    "SELECT COUNT(*)::int FROM audit_log WHERE action IN ('login_approve', 'login_reject') AND detail LIKE $1 AND detail LIKE '%rows=1%'",
    [`request=${id} %`]);

  console.log(`--- HR approves while Super Admin rejects, same request, ${ROUNDS} times`);
  let oneWinner = 0;
  let consistent = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const { id } = await newRequest();
    const [a, b] = await Promise.all([
      hr.post(`/approvals/${id}/approve`, {}, hrTok),
      sa.post(`/approvals/${id}/reject`, {}, saTok),
    ]);
    void a; void b;
    const row = await db.row('SELECT status, decided_by FROM login_requests WHERE id = $1', [id]);
    if (await decisions(id) === 1) oneWinner++;
    if ((row.status === 'approved' && row.decided_by === hrUser.id) || (row.status === 'rejected' && row.decided_by !== hrUser.id)) consistent++;
  }
  check('Exactly one decision sticks every time', oneWinner === ROUNDS, `${oneWinner}/${ROUNDS}`);
  check('The stored decision matches who made it', consistent === ROUNDS, `${consistent}/${ROUNDS}`);

  console.log('--- both approve at once');
  let single = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const { id } = await newRequest();
    await Promise.all([hr.post(`/approvals/${id}/approve`, {}, hrTok), sa.post(`/approvals/${id}/approve`, {}, saTok)]);
    if (await decisions(id) === 1) single++;
  }
  check('Only one approval is recorded', single === ROUNDS, `${single}/${ROUNDS}`);

  console.log('--- the person who loses the race is told who decided');
  {
    const { id } = await newRequest();
    await sa.post(`/approvals/${id}/approve`, {}, saTok);
    await hr.post(`/approvals/${id}/approve`, {}, hrTok);
    const page = await hr.req('/approvals');
    check('Second approver sees who already decided', /already approved by/i.test(page.text));
  }

  console.log('--- "Approve all" only approves what the approver saw');
  {
    const first = await newRequest();
    const page = await hr.req('/approvals'); // HR sees this one
    const shown = [...page.text.matchAll(/name="ids" value="(\d+)"/g)].map((m) => m[1]);
    // a second staff account starts logging in after HR loaded the page
    const later = await mk('race_staff2', 'admin');
    void later;
    const w2 = await login('race_staff2', 'test1234');
    void w2;
    const unseen = Number(await db.value(
      "SELECT id FROM login_requests WHERE login_id = 'race_staff2' AND status = 'pending' ORDER BY id DESC LIMIT 1"));
    await hr.post('/approvals/approve-all', { ids: shown.length ? shown : [String(first.id)] }, hrTok);
    const seenRow = await db.value('SELECT status FROM login_requests WHERE id = $1', [first.id]);
    const unseenRow = await db.value('SELECT status FROM login_requests WHERE id = $1', [unseen]);
    check('The request on screen is approved', seenRow === 'approved', seenRow);
    check('A request that arrived later is NOT approved', unseenRow === 'pending', unseenRow);
  }

  console.log('--- an expired request cannot be approved');
  {
    const { id } = await newRequest();
    await db.query("UPDATE login_requests SET requested_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [id]);
    await hr.post(`/approvals/${id}/approve`, {}, hrTok);
    const st = await db.value('SELECT status FROM login_requests WHERE id = $1', [id]);
    check('Approving a request past its time limit does nothing', st !== 'approved', st);
  }

  console.log('--- one approval opens one session');
  {
    const { w, id } = await newRequest();
    await sa.post(`/approvals/${id}/approve`, {}, saTok);
    const outs = await Promise.all([1, 2, 3].map(() => w.post('/login/complete', {}, w.token)));
    const opened = await db.value(
      "SELECT COUNT(*)::int FROM audit_log WHERE action = 'login' AND login_id = 'race_staff' AND created_at > NOW() - INTERVAL '5 seconds'");
    check('Three "complete" clicks at once open exactly one session', opened === 1, `${opened} sessions; ${outs.map((o) => o.status).join(',')}`);
  }

  console.log('--- the same person logging in twice at once');
  {
    await db.query("UPDATE login_requests SET status = 'expired' WHERE login_id = 'race_staff' AND status = 'pending'");
    await Promise.all([1, 2, 3, 4].map(() => login('race_staff', 'test1234')));
    const pend = await db.value("SELECT COUNT(*)::int FROM login_requests WHERE login_id = 'race_staff' AND status = 'pending'");
    check('Only one pending request per person', pend === 1, `${pend} pending`);
  }

  for (const k of keep) await db.query('UPDATE settings SET value = $2 WHERE key = $1', [k.key, JSON.stringify(k.value)]);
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
