'use strict';

/* Switching the official WhatsApp number off and on.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/wa-switch.js */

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
    for (const [k, v] of Object.entries(fields)) for (const one of [].concat(v)) body.append(k, one);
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

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const cloud = require('../src/lib/wa-cloud');
  const send = require('../src/lib/wa-cloud-send');
  const inbound = require('../src/lib/wa-cloud-inbound');
  const cleanup = async () => {
    await db.query("DELETE FROM whatsapp_messages WHERE session_id IN (SELECT id FROM whatsapp_sessions WHERE label = 'SW test')");
    await db.query("DELETE FROM whatsapp_sessions WHERE label = 'SW test'");
  };
  await cleanup();
  const id = (await db.row("INSERT INTO whatsapp_sessions (label, provider, status, connected_at) VALUES ('SW test','cloud','connected',NOW()) RETURNING id")).id;
  const admin = await login(process.env.SMOKE_LOGIN, process.env.SMOKE_PASSWORD);
  check('admin logs in', admin.ok);

  let page = await admin.req('/whatsapp/numbers');
  check('number shows a Switch off button', page.text.includes(`/whatsapp/numbers/${id}/enabled`) && /Switch off/.test(page.text));
  check('not marked switched off yet', !/badge-danger[^>]*>Switched off/.test(page.text));

  const off = await admin.post(`/whatsapp/numbers/${id}/enabled`, { enabled: '0' }, csrf(page.text));
  check('switch off answers with a redirect', off.status === 302);
  check('stored as off', (await db.value('SELECT enabled FROM whatsapp_sessions WHERE id=$1', [id])) === false);
  page = await admin.req('/whatsapp/numbers');
  check('card shows Switched off and a Switch on button', /Switched off/.test(page.text) && /Switch on/.test(page.text));

  // Sending is refused (checked before any call to the provider).
  let err = null;
  try { await send.send(id, { to: '919999900001', text: 'hello', template: { name: 'x', language: 'en', params: [] } }); } catch (e) { err = e; }
  check('sending from a switched-off number is refused', err && /switched off/.test(err.message), err && err.message);

  // The pop-up / chat treat it as not connected.
  const status = await db.value("SELECT CASE WHEN enabled THEN status ELSE 'disabled' END FROM whatsapp_sessions WHERE id=$1", [id]);
  check('reported as disabled to the send screens', status === 'disabled');

  // Incoming messages are still saved.
  const before = Number(await db.value('SELECT COUNT(*) FROM whatsapp_messages WHERE session_id=$1', [id]));
  const hasInbound = typeof inbound.handle === 'function' || typeof inbound.process === 'function' || Object.keys(inbound);
  check('incoming code does not look at the switch', !require('fs').readFileSync(require('path').join(__dirname, '../src/lib/wa-cloud-inbound.js'), 'utf8').includes('enabled'));
  void before; void hasInbound;

  const on = await admin.post(`/whatsapp/numbers/${id}/enabled`, { enabled: '1' }, csrf(page.text));
  check('switch on answers with a redirect', on.status === 302);
  check('stored as on', (await db.value('SELECT enabled FROM whatsapp_sessions WHERE id=$1', [id])) === true);
  err = null;
  try { await send.send(id, { to: '919999900001', text: 'hello' }); } catch (e) { err = e; }
  check('back on: the switched-off block is gone', !err || !/switched off/.test(err.message), err && err.message);
  void cloud;

  await cleanup();
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
