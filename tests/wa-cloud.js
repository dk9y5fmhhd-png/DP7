'use strict';

/* Official WhatsApp (cloud) number against a fake vendor.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/wa-cloud.js */

process.env.PORT = process.env.PORT || '3992';
const SECRET = 'test-secret-test-secret-test-secret-0123456789';
process.env.WA_CLOUD_API_KEY = '00000000-aaaa-bbbb-cccc-000000000000';
process.env.WA_CLOUD_PHONE_NUMBER_ID = '555111';
process.env.WA_CLOUD_WABA_ID = '777222';
process.env.WA_CLOUD_WEBHOOK_SECRET = SECRET;
process.env.WA_CLOUD_BASE_URL = 'http://127.0.0.1:47310';
const http = require('http');
const vendor = { calls: [], nextId: null, n: 0, fail: null };
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    vendor.calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && /message_templates/.test(req.url)) return res.end(JSON.stringify({ data: [
      { name: 'hello_welcome', language: 'en', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}, welcome' }] },
      { name: 'wcimp_hindi', language: 'hi', status: 'APPROVED', components: [{ type: 'BODY', text: 'नमस्ते {{1}}' }, { type: 'FOOTER', text: 'DP7' }] },
      { name: 'wcimp_pending', language: 'en', status: 'PENDING', components: [{ type: 'BODY', text: 'Not yet' }] },
      { name: 'wcimp_image', language: 'en', status: 'APPROVED', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Look' }] },
      { name: 'wcimp_named', language: 'en', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{name}}' }] },
    ] }));
    if (body && body.template && body.template.name === 'bad_tpl') {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { message: 'Template does not exist', code: 132001 } }));
    }
    const id = vendor.nextId || `wamid.T${++vendor.n}`;
    vendor.nextId = null;
    res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ wa_id: body && body.to }], messages: [{ id }] }));
  });
}).listen(47310);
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
const NUMS = { a: '9876500001', b: '9876500002', c: '9876500003' };
const NAMES = ['wc_a', 'wc_b', 'wc_c'];

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));
  const db = require('../src/db');
  const bcrypt = require('bcryptjs');
  const send = require('../src/lib/wa-cloud-send');

  const cleanup = async () => {
    await db.query("DELETE FROM whatsapp_messages WHERE number LIKE '9198765000%'");
    await db.query("DELETE FROM whatsapp_opt_outs WHERE number LIKE '9198765000%'");
    await db.query("DELETE FROM whatsapp_webhook_events");
    await db.query("DELETE FROM whatsapp_templates WHERE name LIKE 'T wc%' OR name LIKE 'wcimp%' OR name = 'hello_welcome'");
    await db.query("DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE login_id = 't_wc_caller')");
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM whatsapp_session_users WHERE session_id IN (SELECT id FROM whatsapp_sessions WHERE label LIKE 'T wc%')");
    await db.query("DELETE FROM whatsapp_sessions WHERE label LIKE 'T wc%'");
    await db.query("DELETE FROM users WHERE login_id = 't_wc_caller'");
  };
  await cleanup();

  const hash = await bcrypt.hash('test1234', 10);
  const caller = await db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ('T WC Caller', 't_wc_caller', $1, 'admin', $2, FALSE) RETURNING id`,
    [hash, ['whatsapp', 'whatsapp.send', 'mycalls', 'customers']]);
  const add = (u, mobile) => db.query(
    `INSERT INTO customers (username, mobile, status, assigned_to, deposit_count, deposit_amount, first_deposit, last_deposit)
     VALUES ($1, $2, 'inactive', $3, 2, 500, CURRENT_DATE - 20, CURRENT_DATE - 5)`, [u, mobile, caller.id]);
  await add('wc_a', NUMS.a); await add('wc_b', NUMS.b); await add('wc_c', NUMS.c);

  const sa = await login(process.env.SMOKE_LOGIN || 'admin', process.env.SMOKE_PASSWORD || 'admin123');
  const sc = await login('t_wc_caller', 'test1234');
  check('sessions open', sa.ok && sc.ok);

  // --- numbers page: add the official number
  let pg = await sa.req('/whatsapp/numbers');
  check('Numbers page offers the official number', /Add the official number/.test(pg.text), pg.status);
  let out = await sa.post('/whatsapp/numbers', { provider: 'cloud', label: 'T wc Official', daily_cap: '100' }, csrf(pg.text));
  const session = await db.row("SELECT * FROM whatsapp_sessions WHERE label = 'T wc Official'");
  check('Official number added (provider cloud, connected)', session && session.provider === 'cloud' && session.status === 'connected');
  pg = await sa.req('/whatsapp/numbers');
  check('Page shows it as Official and no longer offers a second one', />Official</.test(pg.text) && !/Add the official number/.test(pg.text));
  out = await sa.post('/whatsapp/numbers', { provider: 'cloud', label: 'T wc Second' }, csrf(pg.text));
  check('A second official number is refused', (await db.value("SELECT COUNT(*)::int FROM whatsapp_sessions WHERE provider = 'cloud' AND deleted_at IS NULL")) === 1);
  await db.query('INSERT INTO whatsapp_session_users (session_id, user_id) VALUES ($1,$2)', [session.id, caller.id]);

  // --- templates
  let tp = await sa.req('/whatsapp/templates');
  await sa.post('/whatsapp/templates', { name: 'T wc Hello', language: 'en', body: 'Hi {1}, welcome', cloud_name: 'hello_welcome', cloud_language: 'en' }, csrf(tp.text));
  await sa.post('/whatsapp/templates', { name: 'T wc Plain', language: 'en', body: 'Plain text {1}' }, csrf(tp.text));
  await sa.post('/whatsapp/templates', { name: 'T wc Bad', language: 'en', body: 'Bad {1}', cloud_name: 'bad_tpl' }, csrf(tp.text));
  const bad = await sa.post('/whatsapp/templates', { name: 'T wc Weird', language: 'en', body: 'x', cloud_name: 'Has Spaces!' }, csrf(tp.text));
  check('Official template saved with its name and language', (await db.row("SELECT cloud_name, cloud_language FROM whatsapp_templates WHERE name = 'T wc Hello'"))?.cloud_name === 'hello_welcome');
  check('A bad official name is refused', !(await db.value("SELECT 1 FROM whatsapp_templates WHERE name = 'T wc Weird'")));
  const tplId = (n) => db.value('SELECT id FROM whatsapp_templates WHERE name = $1', [n]);

  // --- import the vendor's approved templates
  tp = await sa.req('/whatsapp/templates');
  check('Templates page offers the import button', /Get templates from vendor/.test(tp.text));
  await sa.post('/whatsapp/templates/import', {}, csrf(tp.text));
  const imp = await db.rows("SELECT name, language, body, cloud_name, cloud_language FROM whatsapp_templates WHERE name IN ('hello_welcome','wcimp_hindi','wcimp_pending','wcimp_image','wcimp_named') ORDER BY name");
  check('Import adds only the plain approved ones', imp.map((r) => r.name).join() === 'hello_welcome,wcimp_hindi', imp.map((r) => r.name).join());
  check('Import turns {{1}} into {1} and keeps the official name and language', imp[0].body === 'Hi {1}, welcome' && imp[0].cloud_name === 'hello_welcome' && imp[0].cloud_language === 'en' && imp[1].language === 'hi' && imp[1].body === 'नमस्ते {1}');
  tp = await sa.req('/whatsapp/templates');
  check('The result says 2 added and 2 not imported (the pending one is ignored)', /Imported 2 from the vendor; 0 already in the list; 2 not imported/.test(tp.text));
  await sa.post('/whatsapp/templates/import', {}, csrf(tp.text));
  check('A second import adds nothing new', (await db.value("SELECT COUNT(*)::int FROM whatsapp_templates WHERE name IN ('hello_welcome','wcimp_hindi')")) === 2);
  const callerPage = await sc.post('/whatsapp/templates/import', {}, csrf((await sc.req('/whatsapp/customer/wc_a')).text));
  check('A caller cannot import', callerPage.status !== 200 && (await db.value("SELECT COUNT(*)::int FROM whatsapp_templates WHERE name = 'wcimp_hindi'")) === 1);

  // --- sending a template
  const sendTpl = async (user, tpl, value = 'Ravi') => {
    const page = await sc.req(`/whatsapp/customer/${user}`);
    return sc.post(`/whatsapp/customer/${user}`, { session_id: session.id, template_id: await tplId(tpl), value }, csrf(page.text));
  };
  vendor.calls = [];
  await sendTpl('wc_a', 'T wc Hello');
  const call = vendor.calls.find((c) => c.method === 'POST');
  check('Vendor got the template request on the right URL', call && call.url === '/v23.0/555111/messages', call && call.url);
  check('Both key headers were sent', call && call.headers.authorization === `Bearer ${process.env.WA_CLOUD_API_KEY}` && call.headers['x-api-key'] === process.env.WA_CLOUD_API_KEY);
  check('Payload: template name, language, values and number', call && call.body.type === 'template' && call.body.template.name === 'hello_welcome'
    && call.body.template.language.code === 'en' && call.body.template.components[0].parameters[0].text === 'Ravi' && call.body.to === '91' + NUMS.a, JSON.stringify(call && call.body));
  const m1 = await db.row("SELECT * FROM whatsapp_messages WHERE number = $1 AND direction = 'out'", ['91' + NUMS.a]);
  check('Message saved: text, template, agent, pending status', m1 && m1.body === 'Hi Ravi, welcome' && m1.template_name === 'hello_welcome'
    && m1.sent_by === caller.id && m1.delivery_status === 1 && m1.session_id === session.id);

  vendor.calls = [];
  await sendTpl('wc_b', 'T wc Plain');
  check('A template without an official name is refused and nothing is sent', vendor.calls.length === 0 && !(await db.value("SELECT 1 FROM whatsapp_messages WHERE number = $1", ['91' + NUMS.b])));
  await sendTpl('wc_b', 'T wc Bad');
  const after = await sc.req('/whatsapp/customer/wc_b');
  check('A vendor error is shown in words and nothing is saved', /does not exist or is not approved/.test(after.text) && !(await db.value("SELECT 1 FROM whatsapp_messages WHERE number = $1", ['91' + NUMS.b])));

  // --- the 24-hour window
  let err = null;
  try { await send.send(session.id, { to: NUMS.b, text: 'Good morning', isReply: true }); } catch (e) { err = e; }
  check('Free text before the customer writes is refused (24-hour rule)', err && err.code === 131047 && /24-hour/.test(err.message), err && err.message);

  // --- what the agent sees on the chat page
  const pb = await sc.req('/whatsapp/customer/wc_b');
  check('Picker marks the official number', /T wc Official[^<]*· Official</.test(pb.text), '');
  check('No reply yet: page says only a template can start the chat', /only an approved template can start this chat/.test(pb.text) && !/class="wa-reply"/.test(pb.text));

  // --- webhook
  const url = (t = SECRET) => `/wa-cloud/webhook/${t}`;
  const hook = (payload, t) => fetch(`http://127.0.0.1:${process.env.PORT}${url(t)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const inboundText = (from, id, text, ts = Math.floor(Date.now() / 1000)) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ from, id, timestamp: String(ts), type: 'text', text: { body: text } }] } }] }] });
  check('Webhook with a wrong secret is refused', (await hook(inboundText('91' + NUMS.a, 'wamid.X1', 'hi'), 'wrong')).status === 404);
  const hs = await fetch(`http://127.0.0.1:${process.env.PORT}${url()}?hub.mode=subscribe&hub.challenge=abc123`);
  check('Meta-style handshake returns the challenge', (await hs.text()) === 'abc123');
  const r1 = await hook(inboundText('91' + NUMS.a, 'wamid.IN1', 'Yes I want to deposit'));
  check('Inbound message accepted', r1.status === 200);
  const inA = await db.row("SELECT * FROM whatsapp_messages WHERE provider_message_id = 'wamid.IN1'");
  check('Inbound saved against the customer and number', inA && inA.direction === 'in' && inA.body === 'Yes I want to deposit' && inA.number === '91' + NUMS.a && inA.customer_id && inA.session_id === session.id);
  await hook(inboundText('91' + NUMS.a, 'wamid.IN1', 'Yes I want to deposit'));
  check('A repeated webhook does not duplicate', (await db.value("SELECT COUNT(*)::int FROM whatsapp_messages WHERE provider_message_id = 'wamid.IN1'")) === 1);
  check("The customer's caller got a notification", (await db.value("SELECT COUNT(*)::int FROM notifications WHERE user_id = $1 AND kind = 'whatsapp_reply'", [caller.id])) === 1);
  await hook({ entry: [{ changes: [{ value: { messages: [{ from: '91' + NUMS.c, id: 'wamid.IMG', timestamp: String(Math.floor(Date.now() / 1000)), type: 'image', image: { id: 'm1', caption: 'my slip' } }] } }] }] });
  const img = await db.row("SELECT body, media_type FROM whatsapp_messages WHERE provider_message_id = 'wamid.IMG'");
  check('A photo is saved with its type and caption', img && img.media_type === 'image' && img.body === 'my slip');
  await hook(inboundText('919999999999', 'wamid.UNK', 'who is this'));
  check('A message from an unknown number is saved without a customer', (await db.row("SELECT customer_id FROM whatsapp_messages WHERE provider_message_id = 'wamid.UNK'"))?.customer_id === null);
  await db.query("DELETE FROM whatsapp_messages WHERE provider_message_id = 'wamid.UNK'");

  // --- free text now that the window is open
  vendor.calls = [];
  const chatPage = await sc.req(`/whatsapp/customer/wc_a`);
  const reply = await sc.post(`/whatsapp/chat/${inA.id}`, { text: 'Great, good morning!' }, csrf(chatPage.text));
  const tcall = vendor.calls.find((c) => c.method === 'POST');
  check('Inside 24 hours a normal text goes out', tcall && tcall.body.type === 'text' && tcall.body.text.body === 'Great, good morning!' && tcall.body.to === '91' + NUMS.a, JSON.stringify(tcall && tcall.body));
  const outText = await db.row("SELECT * FROM whatsapp_messages WHERE body = 'Great, good morning!'");
  check('That reply is saved with the agent and no template', outText && outText.template_name === null && outText.sent_by === caller.id);

  // --- window status on the page
  const open1 = await sc.req('/whatsapp/customer/wc_a');
  check('Open window: shows the time left and the reply box', /Free text is open for 23h \d+m more/.test(open1.text) && /class="wa-reply"/.test(open1.text), (open1.text.match(/Free text is open[^<]*/) || [''])[0]);
  const inAt = await db.value('SELECT message_at FROM whatsapp_messages WHERE id = $1', [inA.id]);
  await db.query("UPDATE whatsapp_messages SET message_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [inA.id]);
  const closed1 = await sc.req('/whatsapp/customer/wc_a');
  check('Closed window: says so, no reply box, template form still there', /Window closed/.test(closed1.text) && !/class="wa-reply"/.test(closed1.text) && /name="template_id"/.test(closed1.text));
  await db.query("UPDATE whatsapp_messages SET message_at = $2 WHERE id = $1", [inA.id, inAt]);

  // --- ticks
  const status = (id, st, errors) => ({ entry: [{ changes: [{ value: { statuses: [{ id, status: st, recipient_id: '91' + NUMS.a, ...(errors ? { errors } : {}) }] } }] }] });
  await hook(status(m1.provider_message_id, 'sent'));
  check('sent tick → 2', (await db.value('SELECT delivery_status FROM whatsapp_messages WHERE id = $1', [m1.id])) === 2);
  await hook(status(m1.provider_message_id, 'read'));
  check('read tick → 4', (await db.value('SELECT delivery_status FROM whatsapp_messages WHERE id = $1', [m1.id])) === 4);
  await hook(status(m1.provider_message_id, 'delivered'));
  check('a late delivered does not move it back', (await db.value('SELECT delivery_status FROM whatsapp_messages WHERE id = $1', [m1.id])) === 4);
  await hook(status(outText.provider_message_id, 'failed', [{ code: 131026, title: 'Undeliverable' }]));
  const failed = await db.row('SELECT delivery_status, delivery_error FROM whatsapp_messages WHERE id = $1', [outText.id]);
  check('failed → 0 with the error code', failed.delivery_status === 0 && failed.delivery_error === '131026');
  // a tick that arrives before our own row exists
  vendor.nextId = 'wamid.RACE';
  await hook(status('wamid.RACE', 'delivered'));
  await sendTpl('wc_c', 'T wc Hello', 'Sam');
  check('A tick that arrived early is applied once the message is saved', (await db.value("SELECT delivery_status FROM whatsapp_messages WHERE provider_message_id = 'wamid.RACE'")) === 3);

  // --- opt-out
  await hook(inboundText('91' + NUMS.c, 'wamid.STOP', 'STOP'));
  check('A STOP reply is recorded as do-not-contact', Boolean(await db.value("SELECT 1 FROM whatsapp_opt_outs WHERE number = $1", ['91' + NUMS.c])));
  vendor.calls = [];
  await db.query("DELETE FROM whatsapp_messages WHERE provider_message_id = 'wamid.RACE'");
  await sendTpl('wc_c', 'T wc Hello', 'Sam');
  check('After STOP nothing is sent to that number', vendor.calls.length === 0);

  // --- daily limit
  await db.query('UPDATE whatsapp_sessions SET daily_cap = 1 WHERE id = $1', [session.id]);
  vendor.calls = [];
  await sendTpl('wc_b', 'T wc Hello', 'Bo');
  check('The daily limit stops sending', vendor.calls.length === 0);
  await db.query('UPDATE whatsapp_sessions SET daily_cap = 100 WHERE id = $1', [session.id]);

  // --- logging
  const ev = await db.row("SELECT COUNT(*)::int AS n, COUNT(processed_at)::int AS ok FROM whatsapp_webhook_events");
  check('Every accepted webhook call is logged and marked processed', ev.n >= 10 && ev.ok === ev.n, JSON.stringify(ev));
  check('A refused (wrong secret) call is not logged', !(await db.value("SELECT 1 FROM whatsapp_webhook_events WHERE payload::text LIKE '%wamid.X1%'")));

  // --- the QR (Baileys) service leaves the official number alone
  const { WhatsappService } = require('../src/wa/service');
  const svc = new WhatsappService({ loadBaileys: () => { throw new Error('must not start a QR link for the official number'); } });
  let started = true;
  try { await svc.init(); } catch (e) { started = false; }
  clearInterval(svc.sweepTimer);
  check('The QR service does not touch the official number at start-up', started && svc.live.size === 0 && (await db.value('SELECT status FROM whatsapp_sessions WHERE id = $1', [session.id])) === 'connected');
  await db.query(`INSERT INTO whatsapp_messages (session_id, direction, remote_jid, number, conversation_key, body, provider_message_id, delivery_status, message_at)
                  VALUES ($1,'out','x','9198765000-9','9198765000-9','old pending','wamid.OLD',1, NOW() - INTERVAL '2 days')`, [session.id]);
  await svc.sweepStale();
  check('The QR stale sweep does not fail an official message that is still pending', (await db.value("SELECT delivery_status FROM whatsapp_messages WHERE provider_message_id = 'wamid.OLD'")) === 1);

  // --- the WhatsApp screen: chat list on the left, chat on the right, ticks
  // A template nobody has answered yet must be in the list too (a chat where only we wrote).
  const wcB = await db.row("SELECT id FROM customers WHERE username = 'wc_b'");
  await send.send(session.id, { to: NUMS.b, text: 'Hello from us', template: { name: 'hello_welcome', language: 'en', params: ['x'] }, customerId: wcB.id, sentBy: caller.id, sentByName: 't_wc_caller' });
  let app = await sc.req('/whatsapp');
  check('A chat where only we wrote (no reply yet) is in the list', />wc_b</.test(app.text));
  check('Agent opens the WhatsApp screen with the chat list', app.status === 200 && /class="wa-app/.test(app.text) && /class="wa-side"/.test(app.text) && /wc_a/.test(app.text) && /wc_c/.test(app.text), app.status);
  check('Pills count: 1 needs a reply, 1 failed', /Needs reply \(1\)/.test(app.text) && /Failed \(1\)/.test(app.text), (app.text.match(/Needs reply \(\d+\)|Failed \(\d+\)/g) || []).join());
  const needs = await sc.req('/whatsapp?f=needs');
  check('"Needs reply" shows only chats where the customer wrote last', />wc_c</.test(needs.text) && !/>wc_a</.test(needs.text));
  const failedList = await sc.req('/whatsapp?f=failed');
  check('"Failed" shows only chats whose last message failed', />wc_a</.test(failedList.text) && !/>wc_c</.test(failedList.text));
  const found = await sc.req('/whatsapp?q=good+morning');
  check('Search finds a chat by its message text', />wc_a</.test(found.text) && !/>wc_c</.test(found.text));
  const chatA = await sc.req('/whatsapp/customer/wc_a');
  check('The chat page has the list and the chat side by side', /class="wa-app/.test(chatA.text) && /class="wa-side"/.test(chatA.text) && /class="wa-pane"/.test(chatA.text));
  check('The sent template is marked, with a blue Read tick', /Template: hello_welcome/.test(chatA.text) && /class="tick t-read"/.test(chatA.text));
  check('A failed message shows the red ! and the reason in words', /class="tick t-fail"/.test(chatA.text) && /could not receive the message/.test(chatA.text));
  check('The Official tag shows on the chat', /class="wa-tag">Official</.test(chatA.text));

  // --- the status report (people who may read all chats)
  const counts = await db.row(
    `SELECT COUNT(*) FILTER (WHERE direction = 'out')::int AS sent,
            COUNT(*) FILTER (WHERE direction = 'out' AND delivery_status >= 3)::int AS delivered,
            COUNT(*) FILTER (WHERE direction = 'out' AND delivery_status >= 4)::int AS read,
            COUNT(*) FILTER (WHERE direction = 'out' AND delivery_status = 0)::int AS failed,
            COUNT(*) FILTER (WHERE direction = 'in')::int AS replies FROM whatsapp_messages
      WHERE message_at >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date::timestamp AT TIME ZONE 'Asia/Kolkata'`);
  const rep = await sa.req('/whatsapp/report');
  const stat = (html, label) => Number((html.match(new RegExp(`<div class="label">${label}</div><div class="value"[^>]*>(\\d+)<`)) || [])[1]);
  check('Admin opens the report and today\'s totals match the database',
    rep.status === 200 && stat(rep.text, 'Sent') === counts.sent && stat(rep.text, 'Delivered') === counts.delivered
      && stat(rep.text, 'Read') === counts.read && stat(rep.text, 'Failed') === counts.failed && stat(rep.text, 'Replies') === counts.replies,
    JSON.stringify({ page: ['Sent', 'Delivered', 'Read', 'Failed', 'Replies'].map((l) => stat(rep.text, l)), db: counts}));
  check('The totals are not all zero (the test made real messages)', counts.sent >= 2 && counts.read >= 1 && counts.failed >= 1 && counts.replies >= 2, JSON.stringify(counts));
  check('The report lists the agent, the number and the failed message with its reason', /T WC Caller/.test(rep.text) && /T wc Official/.test(rep.text) && /wc_a/.test(rep.text) && /could not receive the message/.test(rep.text));
  const repAgent = await sa.req(`/whatsapp/report?agent=${caller.id}`);
  check('Filtering by the agent keeps their messages', stat(repAgent.text, 'Sent') === counts.sent, String(stat(repAgent.text, 'Sent')));
  const repNobody = await sa.req('/whatsapp/report?agent=999999');
  check('Filtering by an agent with no messages gives zero sent', stat(repNobody.text, 'Sent') === 0);
  const repOld = await sa.req('/whatsapp/report?from=2020-01-01&to=2020-01-02');
  check('A range with no messages says so', /No WhatsApp messages in this range/.test(repOld.text) && stat(repOld.text, 'Sent') === 0);
  const repCaller = await sc.req('/whatsapp/report');
  check('A normal agent cannot open the report', repCaller.status !== 200 && !/By agent/.test(repCaller.text), repCaller.status);
  check('The Report tab is shown to the admin, not to the agent', /href="\/whatsapp\/report"/.test((await sa.req('/whatsapp')).text) && !/href="\/whatsapp\/report"/.test(app.text));

  // --- QR numbers keep working the old way, and the check script's call works
  const cloud = require('../src/lib/wa-cloud');
  const tl = await cloud.listTemplates();
  check('Listing templates reaches the vendor', tl.length === 5 && tl[0].name === 'hello_welcome');
  check('Customer page works for the caller', (await sc.req('/whatsapp/customer/wc_a')).status === 200);

  await cleanup();
  fake.close();
  const failedN = results.filter((x) => !x).length;
  console.log(failedN ? `\n${failedN} FAILED of ${results.length}` : `\nAll ${results.length} passed`);
  process.exit(failedN ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
