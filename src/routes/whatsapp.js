'use strict';

// Staff screens for WhatsApp. This file decides who may send what to whom; the
// WhatsApp process (src/wa) owns the connections.
//
// Super Admin: everything. Others: only customers assigned to them, only from
// numbers assigned to them, and they never see a full mobile number. Pages
// address chats by customer or message id so numbers stay out of addresses.

const express = require('express');
const QRCode = require('qrcode');
const db = require('../db');
const auth = require('../auth');
const access = require('../lib/access');
const wa = require('../lib/wa-client');
const cloud = require('../lib/wa-cloud');
const inbox = require('../lib/whatsapp-inbox');
const C = require('../lib/customers');
const { normalizeNumber } = require('../lib/phone');
const { describeDeliveryError, describeDeliveryErrorShort } = require('../wa/delivery-error');

const router = express.Router();
// Who may do what here (Settings → Roles & permissions):
//   whatsapp       own inbox: message and answer their own customers
//   wa_numbers     add, link, edit, log out and remove numbers
//   wa_history     read every chat, read only, VIP-tier customers left out
//   whatsapp.templates / whatsapp.optouts   templates, do-not-contact list
//   customers.all  every customer's chats, not only their own
//   whatsapp.all   the same, for a back-office person who has no other page (WhatsApp Support role)
const can = (req, key) => auth.can(req.session.user, key);
// Reads all chats but has no inbox of their own (HR by default): history only, read only.
const isHr = (req) => Boolean(req.session.user) && !can(req, 'whatsapp') && can(req, 'wa_history');
const READ_PATHS = /^\/(history|report|chat\/\d+|customer\/[^/]+)\/?$/;
router.use((req, res, next) => {
  if (!req.session.user) return auth.requireLogin(req, res, next);
  if (can(req, 'whatsapp')) return next();
  if (/^\/(numbers|history\/clear)(\/|$)/.test(req.path) && can(req, 'wa_numbers')) return next();
  if (/^\/templates(\/|$)/.test(req.path) && can(req, 'whatsapp.templates')) return next();
  if (/^\/opt-outs(\/|$)/.test(req.path) && can(req, 'whatsapp.optouts')) return next();
  // Read-only chats: any POST falls through to the page check and is refused.
  if (req.method === 'GET' && READ_PATHS.test(req.path) && can(req, 'wa_history')) return next();
  return auth.requirePage('whatsapp')(req, res, next);
});
const V = require('../lib/vip-access');

const PER_PAGE = 100;
const wantsJson = (req) => String(req.get('accept') || '').includes('application/json');
const isAdmin = (req) => auth.seesAll(req.session.user) || can(req, 'whatsapp.all');

// The customer this person may message: their own, or any customer they can see
// when they may answer every chat. Same VIP wall either way.
async function waCustomer(req, username) {
  if (can(req, 'whatsapp.all') && username) {
    const c = await db.row('SELECT * FROM customers WHERE LOWER(username) = LOWER($1)', [username]);
    return c && V.canSee(await V.viewer(req.session.user), c) ? c : null;
  }
  return access.ownCustomer(req.session.user, username);
}
const idOf = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : 0);
const clean = (v, max) => String(v || '').trim().slice(0, max);

function done(req, res, type, message, to) {
  req.session.flash = { type, message };
  res.redirect(to);
}
const handle = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { next(err); }
};

const STATUS_TEXT = { 1: 'Sending', 2: 'Sent', 3: 'Delivered', 4: 'Read', 5: 'Played' };
function present(m) {
  const failed = m.direction === 'out' && m.delivery_status === 0;
  return {
    ...m,
    contact: m.customer_name || (m.number ? C.maskMobile(m.number) : 'Unknown contact'),
    state: m.direction === 'in' ? '' : failed ? 'Not delivered' : STATUS_TEXT[m.delivery_status] || '',
    failure: failed ? describeDeliveryError(m.delivery_error) : '',
    failureShort: failed ? describeDeliveryErrorShort(m.delivery_error) : '',
  };
}

const MESSAGE_SELECT = `SELECT m.*, m.message_at::text AS at, c.username AS customer_name, s.label AS number_label, s.provider AS number_provider
   FROM whatsapp_messages m
   JOIN whatsapp_sessions s ON s.id = m.session_id
   LEFT JOIN customers c ON c.id = m.customer_id`;

// Numbers this person may send from.
function usableNumbers(user) {
  const admin = auth.isSuper(user); // the Super Admin sends from any number
  return db.rows(
    `SELECT s.id, s.label, CASE WHEN s.enabled THEN s.status ELSE 'disabled' END AS status, s.daily_cap, s.provider,
            (SELECT COUNT(*)::int FROM whatsapp_messages m WHERE m.session_id = s.id AND m.direction = 'out'
               AND m.message_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS sent_today
       FROM whatsapp_sessions s
      WHERE s.deleted_at IS NULL
        ${admin ? '' : 'AND EXISTS (SELECT 1 FROM whatsapp_session_users su WHERE su.session_id = s.id AND su.user_id = $1)'}
      ORDER BY s.label`,
    admin ? [] : [user.id]
  );
}

/* ------------------------------ inbox + history ------------------------------ */

// The chat list on the left of the WhatsApp screen (the same on every chat page).
// Read-only viewers (no inbox of their own) get the chat on its own, without the list.
async function chatList(req, selected = null) {
  if (!can(req, 'whatsapp')) return null;
  const admin = isAdmin(req);
  const f = {
    q: clean(req.query.q, 100), filter: ['needs', 'failed'].includes(req.query.f) ? req.query.f : '',
    staff: admin ? idOf(req.query.staff) : 0, n: Math.min(Math.max(parseInt(req.query.n, 10) || 30, 30), 600),
  };
  const scope = { ownerId: admin ? null : req.session.user.id, staffId: f.staff || null, viewer: admin ? await V.viewer(req.session.user) : null };
  const [found, counts] = await Promise.all([
    inbox.conversations({ ...scope, q: f.q, filter: f.filter, limit: f.n }), inbox.pillCounts(scope),
  ]);
  return {
    rows: found.rows.map(present), more: found.more, f, counts, selected, isAdmin: admin,
    staff: admin ? await db.rows('SELECT id, name FROM users ORDER BY name') : [],
  };
}

router.get('/', handle(async (req, res) => {
  res.render('whatsapp_app', {
    title: 'WhatsApp', page: 'whatsapp', tab: 'inbox', isAdmin: isAdmin(req), list: await chatList(req),
  });
}));

router.get('/history', handle(async (req, res) => {
  const admin = isAdmin(req);
  const filters = {
    q: clean(req.query.q, 100), direction: ['in', 'out'].includes(req.query.direction) ? req.query.direction : '',
    number: idOf(req.query.number), page: Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 10_000),
  };
  const params = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const where = [];
  // All customers: everything. "Read all chats": every conversation except
  // VIP-tier customers' (unless their role has that tier). Otherwise: what they
  // sent, plus replies from their own customers.
  if (admin) where.push(V.visibleSql(await V.viewer(req.session.user), 'c.username', params));
  else if (can(req, 'wa_history')) where.push(V.visibleSql(await V.viewer(req.session.user), 'c.username', params));
  else { const me = add(req.session.user.id); where.push(`(m.sent_by = ${me} OR (m.direction = 'in' AND c.assigned_to = ${me}))`); }
  if (filters.direction) where.push(`m.direction = ${add(filters.direction)}`);
  if (filters.number) where.push(`m.session_id = ${add(filters.number)}`);
  if (filters.q) {
    const like = add(`%${filters.q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(LOWER(COALESCE(c.username,'')) LIKE ${like} OR LOWER(COALESCE(m.body,'')) LIKE ${like} OR LOWER(COALESCE(m.sent_by_name,'')) LIKE ${like})`);
  }
  const rows = await db.rows(
    `${MESSAGE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY m.message_at DESC, m.id DESC LIMIT ${PER_PAGE + 1} OFFSET ${(filters.page - 1) * PER_PAGE}`, params
  );
  res.render('whatsapp_list', {
    title: 'WhatsApp history', page: isHr(req) ? 'wa_history' : 'whatsapp', tab: 'history', isAdmin: admin, isHr: isHr(req), filters,
    more: rows.length > PER_PAGE, rows: rows.slice(0, PER_PAGE).map(present),
    allNumbers: await db.rows('SELECT id, label FROM whatsapp_sessions ORDER BY label'),
  });
}));

/* ------------------------------ status report ------------------------------ */

// Sent / Delivered / Read / Failed / Replies for a date range. For people who may read all chats.
router.get('/report', handle(async (req, res) => {
  if (!can(req, 'wa_history')) {
    return res.status(403).render('error', { title: 'Access denied', heading: 'Access denied', message: 'This report is not available.' });
  }
  const D = require('../lib/dates');
  const today = D.todayISO();
  let from = D.isDate(req.query.from) ? req.query.from : today;
  let to = D.isDate(req.query.to) ? req.query.to : today;
  if (to < from) [from, to] = [to, from];
  if ((new Date(to) - new Date(from)) / 86400000 > 92) from = new Date(new Date(to).getTime() - 92 * 86400000).toISOString().slice(0, 10);
  const filters = { from, to, number: idOf(req.query.number), agent: idOf(req.query.agent) };

  const params = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const vis = V.visibleSql(await V.viewer(req.session.user), 'c.username', params);
  const range = `m.message_at >= (${add(from)}::date)::timestamp AT TIME ZONE 'Asia/Kolkata'
                 AND m.message_at < ((${add(to)}::date + 1))::timestamp AT TIME ZONE 'Asia/Kolkata'`;
  const num = filters.number ? `AND m.session_id = ${add(filters.number)}` : '';
  const who = filters.agent
    ? `AND (CASE WHEN m.direction = 'out' THEN m.sent_by = ${add(filters.agent)} ELSE c.assigned_to = ${filters.agent} END)` : '';
  const base = `FROM whatsapp_messages m LEFT JOIN customers c ON c.id = m.customer_id WHERE ${vis} AND ${range} ${num} ${who}`;
  const SUMS = `COUNT(*) FILTER (WHERE m.direction = 'out')::int AS sent,
       COUNT(*) FILTER (WHERE m.direction = 'out' AND m.delivery_status >= 3)::int AS delivered,
       COUNT(*) FILTER (WHERE m.direction = 'out' AND m.delivery_status >= 4)::int AS read,
       COUNT(*) FILTER (WHERE m.direction = 'out' AND m.delivery_status = 0)::int AS failed,
       COUNT(*) FILTER (WHERE m.direction = 'in')::int AS replies`;

  const totals = await db.row(`SELECT ${SUMS} ${base}`, params);
  const byAgent = await db.rows(
    `SELECT COALESCE(CASE WHEN m.direction = 'out' THEN m.sent_by ELSE c.assigned_to END, 0) AS id, ${SUMS}
       ${base} GROUP BY 1 ORDER BY sent DESC, replies DESC`, params);
  const names = new Map((await db.rows('SELECT id, name FROM users')).map((u) => [u.id, u.name]));
  byAgent.forEach((r) => { r.name = names.get(r.id) || '—'; });
  const byNumber = await db.rows(
    `SELECT s.label, s.provider, ${SUMS} ${base.replace('FROM whatsapp_messages m', 'FROM whatsapp_messages m JOIN whatsapp_sessions s ON s.id = m.session_id')}
      GROUP BY s.id, s.label, s.provider ORDER BY sent DESC`, params);
  const failedRows = await db.rows(
    `SELECT m.id, m.message_at::text AS at, m.delivery_error, m.sent_by_name, c.username AS customer_name, u.name AS agent_name
       ${base.replace('LEFT JOIN customers c ON c.id = m.customer_id', 'LEFT JOIN customers c ON c.id = m.customer_id LEFT JOIN users u ON u.id = m.sent_by')}
        AND m.direction = 'out' AND m.delivery_status = 0 ORDER BY m.message_at DESC LIMIT 50`, params);
  failedRows.forEach((r) => {
    r.reason = describeDeliveryError(r.delivery_error);
    r.contact = r.customer_name || 'Unknown contact';
    r.agent = r.agent_name || r.sent_by_name || '—';
  });
  res.render('whatsapp_report', {
    title: 'WhatsApp report', page: isHr(req) ? 'wa_history' : 'whatsapp', tab: 'report', isAdmin: isAdmin(req), isHr: isHr(req),
    filters, totals, byAgent, byNumber, failedRows,
    allNumbers: await db.rows('SELECT id, label FROM whatsapp_sessions WHERE deleted_at IS NULL ORDER BY label'),
    agents: await db.rows("SELECT DISTINCT u.id, u.name FROM users u WHERE EXISTS (SELECT 1 FROM whatsapp_messages x WHERE x.sent_by = u.id) ORDER BY u.name"),
  });
}));

/* ------------------------------ send to a customer ------------------------------ */

// Where a free-text reply to this customer would go: the number they last wrote to.
const replyTarget = (customerId) => db.row(
  `SELECT m.id, s.id AS session_id, s.provider, s.label, s.status FROM whatsapp_messages m
     JOIN whatsapp_sessions s ON s.id = m.session_id AND s.deleted_at IS NULL
    WHERE m.customer_id = $1 AND m.direction = 'in' AND m.number IS NOT NULL
    ORDER BY m.message_at DESC, m.id DESC LIMIT 1`, [customerId]
);

// Official numbers: how long free text stays open for this customer, per number (minutes, 0 = closed).
async function windowsFor(mobile) {
  const to = normalizeNumber(mobile);
  if (!to) return {};
  const rows = await db.rows(
    `SELECT m.session_id,
            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (MAX(m.message_at) + make_interval(hours => $2) - NOW())) / 60))::int AS mins
       FROM whatsapp_messages m JOIN whatsapp_sessions s ON s.id = m.session_id AND s.provider = 'cloud'
      WHERE m.direction = 'in' AND m.number = $1 GROUP BY m.session_id`, [to, require('../lib/wa-cloud-send').WINDOW_HOURS]);
  return Object.fromEntries(rows.map((r) => [r.session_id, r.mins]));
}

// The conversation and everything needed to write in it, for the page and the pop-up.
async function sendContext(req, customer) {
  const messages = await db.rows(
    `${MESSAGE_SELECT} WHERE m.customer_id = $1 ORDER BY m.message_at DESC, m.id DESC LIMIT ${PER_PAGE}`, [customer.id]
  );
  return {
    messages: messages.reverse().map(present), reply: await replyTarget(customer.id),
    me: req.session.user.id, isAdmin: isAdmin(req),
    customer, mobileShown: C.maskMobile(customer.mobile),
    callerName: customer.assigned_to ? await db.value('SELECT name FROM users WHERE id = $1', [customer.assigned_to]) : null,
    numbers: await usableNumbers(req.session.user), windows: await windowsFor(customer.mobile),
    templates: await db.rows('SELECT id, name, language, body FROM whatsapp_templates WHERE is_active ORDER BY name, language'),
    optedOut: Boolean(await db.value('SELECT 1 FROM whatsapp_opt_outs WHERE number = $1', [normalizeNumber(customer.mobile)])),
  };
}

router.get('/customer/:username/dialog', handle(async (req, res) => {
  const customer = await waCustomer(req, req.params.username);
  if (!customer) return res.status(403).end();
  res.render('partials/wa_send_dialog', await sendContext(req, customer));
}));

router.get('/customer/:username', handle(async (req, res) => {
  const own = can(req, 'whatsapp') ? await waCustomer(req, req.params.username) : null;
  if (!own && can(req, 'wa_history')) {
    const c = await db.row('SELECT * FROM customers WHERE LOWER(username) = LOWER($1)', [req.params.username]);
    if (!c || !V.canSee(await V.viewer(req.session.user), c)) {
      return res.status(403).render('error', { title: 'Access denied', heading: 'Access denied', message: 'This chat is not available.' });
    }
    const messages = await db.rows(
      `${MESSAGE_SELECT} WHERE m.customer_id = $1 ORDER BY m.message_at DESC, m.id DESC LIMIT ${PER_PAGE}`, [c.id]);
    await auth.audit(req, 'whatsapp_chat_view', c.username);
    return res.render('whatsapp_chat', {
      title: `WhatsApp · ${c.username}`, page: can(req, 'whatsapp') ? 'whatsapp' : 'wa_history', readOnly: true, isAdmin: false,
      customer: c, mobileShown: C.maskMobile(c.mobile), messages: messages.reverse().map(present), me: req.session.user.id,
      list: null,
    });
  }
  const customer = own;
  if (!customer) {
    return res.status(403).render('error', { title: 'Access denied', heading: 'This customer is not yours', message: 'You can only message customers assigned to you.' });
  }
  res.render('whatsapp_chat', {
    title: `WhatsApp · ${customer.username}`, page: 'whatsapp', ...(await sendContext(req, customer)),
    readOnly: !can(req, 'whatsapp.send'), list: await chatList(req, { username: customer.username }),
  });
}));

// "Hello {1}" + values -> text. Every placeholder needs a value.
function renderTemplate(body, values) {
  return body.replace(/\{([1-9])\}/g, (_, n) => {
    const v = clean(values[n - 1], 200);
    if (!v) throw new Error(`Fill in value {${n}}.`);
    return v;
  });
}

router.post('/customer/:username', handle(async (req, res) => {
  const back = `/whatsapp/customer/${encodeURIComponent(req.params.username)}`;
  // The pop-up asks for JSON; the full page gets a redirect with a message.
  const answer = (type, message, to = back) => (wantsJson(req)
    ? res.json({ ok: type === 'success', message: res.locals._tm(message) })
    : done(req, res, type, message, to));
  const customer = await waCustomer(req, req.params.username);
  if (!customer) return answer('error', 'That customer is not assigned to you.', '/whatsapp');
  try {
    if (customer.do_not_contact) throw new Error('This customer is marked "Do Not Contact".');
    const number = (await usableNumbers(req.session.user)).find((n) => n.id === idOf(req.body.session_id));
    if (!number) throw new Error('Choose a WhatsApp number assigned to you.');
    const template = await db.row('SELECT body, language, cloud_name, cloud_language FROM whatsapp_templates WHERE id = $1 AND is_active', [idOf(req.body.template_id)]);
    if (!template) throw new Error('Choose a template.');
    const values = [].concat(req.body.value || []);
    const text = renderTemplate(template.body, values);
    // An official number can only send a template Meta has approved.
    let approved = null;
    if (number.provider === 'cloud') {
      if (!template.cloud_name) throw new Error('This template is not approved for the official number. Choose another.');
      const count = Math.max(0, ...[...template.body.matchAll(/\{([1-9])\}/g)].map((m) => Number(m[1])));
      approved = {
        name: template.cloud_name, language: template.cloud_language || template.language,
        params: values.slice(0, count).map((v) => clean(v, 200)),
      };
    }
    await wa.send(number.id, {
      to: normalizeNumber(customer.mobile), text, customerId: customer.id,
      sentBy: req.session.user.id, sentByName: req.session.user.login_id,
      ...(approved ? { template: approved } : {}),
    });
    await auth.audit(req, 'whatsapp_send', `${customer.username} number=${number.id}`);
    answer('success', 'Message sent.');
  } catch (err) {
    answer('error', err.message);
  }
}));

/* ------------------------------ one conversation ------------------------------ */

// The conversation a message belongs to, if this person may see and answer it.
async function conversation(req, messageId) {
  const m = await db.row(
    `SELECT m.session_id, m.conversation_key FROM whatsapp_messages m WHERE m.id = $1`, [messageId]
  );
  if (!m) return null;
  const messages = (await db.rows(
    `${MESSAGE_SELECT} WHERE m.session_id = $1 AND m.conversation_key = $2
     ORDER BY m.message_at DESC, m.id DESC LIMIT ${PER_PAGE}`, [m.session_id, m.conversation_key]
  )).reverse();
  const last = [...messages].reverse().find((x) => x.customer_id);
  const customer = last ? await db.row('SELECT * FROM customers WHERE id = $1', [last.customer_id]) : null;
  const user = req.session.user;
  const viewer = await V.viewer(user);
  const own = can(req, 'whatsapp') && (isAdmin(req) ? (!customer || V.canSee(viewer, customer))
    : Boolean(customer && customer.assigned_to === user.id && V.canSee(viewer, customer)));
  let readOnly = false;
  if (!own) {
    // "Read all chats": look, never answer.
    if (!can(req, 'wa_history') || req.method !== 'GET') return null;
    if (customer && !V.canSee(viewer, customer)) return null;
    readOnly = true;
  }
  const incoming = [...messages].reverse().find((x) => x.direction === 'in');
  return { sessionId: m.session_id, messages, customer, number: incoming?.number || null, hasReply: Boolean(incoming), readOnly };
}

router.get('/chat/:id', handle(async (req, res) => {
  const chat = await conversation(req, idOf(req.params.id));
  if (!chat) return res.status(404).render('error', { title: 'Not found', heading: 'Chat not found', message: 'It may belong to another caller.' });
  // A known customer has one chat page, whichever way it was opened.
  if (chat.customer) {
    // Keep the search / filter the list was showing.
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(`/whatsapp/customer/${encodeURIComponent(chat.customer.username)}${qs}`);
  }
  const incoming = [...chat.messages].reverse().find((m) => m.direction === 'in' && m.number);
  if (chat.readOnly) await auth.audit(req, 'whatsapp_chat_view', `chat=${req.params.id}`);
  res.render('whatsapp_chat', {
    title: 'WhatsApp chat', page: can(req, 'whatsapp') ? 'whatsapp' : 'wa_history', readOnly: chat.readOnly || !can(req, 'whatsapp.send'), isAdmin: isAdmin(req), customer: null,
    mobileShown: chat.number ? C.maskMobile(chat.number) : 'number hidden by WhatsApp',
    messages: chat.messages.map(present), me: req.session.user.id,
    reply: incoming ? { id: incoming.id, session_id: chat.sessionId, ...(await db.row("SELECT label, CASE WHEN enabled THEN status ELSE 'disabled' END AS status, provider FROM whatsapp_sessions WHERE id = $1", [chat.sessionId])) } : null,
    windows: chat.number ? await windowsFor(chat.number) : {},
    optedOut: Boolean(chat.number && await db.value('SELECT 1 FROM whatsapp_opt_outs WHERE number = $1', [chat.number])),
    list: await chatList(req, { chatId: idOf(req.params.id) }),
  });
}));

router.post('/chat/:id', handle(async (req, res) => {
  const id = idOf(req.params.id);
  const chat = await conversation(req, id);
  const back = chat?.customer ? `/whatsapp/customer/${encodeURIComponent(chat.customer.username)}` : `/whatsapp/chat/${id}`;
  const answer = (type, message) => (wantsJson(req)
    ? res.json({ ok: type === 'success', message: res.locals._tm(message) })
    : done(req, res, type, message, chat ? back : '/whatsapp'));
  if (!chat) return answer('error', 'Chat not found.');
  try {
    // Free text only answers someone who wrote to us.
    if (!chat.hasReply || !chat.number) throw new Error('This chat cannot be answered from here.');
    if (chat.customer?.do_not_contact) throw new Error('This customer is marked "Do Not Contact".');
    const text = clean(req.body.text, 1000);
    if (!text) throw new Error('Write a reply first.');
    await wa.send(chat.sessionId, {
      to: chat.number, text, isReply: true, customerId: chat.customer?.id || null,
      sentBy: req.session.user.id, sentByName: req.session.user.login_id,
    });
    await auth.audit(req, 'whatsapp_reply', `chat=${id}`);
    answer('success', 'Reply sent.');
  } catch (err) {
    answer('error', err.message);
  }
}));

/* ------------------------------ numbers (Super Admin and HR) ------------------------------ */

const numbersAdmin = auth.requirePerm('wa_numbers');
const templatesAdmin = auth.requirePerm('whatsapp.templates');
const optOutsAdmin = auth.requirePerm('whatsapp.optouts');
const NUMBERS = '/whatsapp/numbers';

router.get('/numbers', numbersAdmin, handle(async (req, res) => {
  const numbers = await db.rows(
    `SELECT s.*, COALESCE(ARRAY_AGG(su.user_id) FILTER (WHERE su.user_id IS NOT NULL), '{}') AS user_ids,
            (s.restriction_active AND (s.restriction_until IS NULL OR s.restriction_until > NOW())) AS restricted_now,
            s.restriction_until::text AS until_text, s.restriction_checked_at::text AS checked_text,
            (SELECT COUNT(*)::int FROM whatsapp_messages m WHERE m.session_id = s.id AND m.direction = 'out'
               AND m.message_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS sent_today
       FROM whatsapp_sessions s LEFT JOIN whatsapp_session_users su ON su.session_id = s.id
      WHERE s.deleted_at IS NULL GROUP BY s.id ORDER BY s.id`
  );
  const refusals = await inbox.refusals();
  numbers.forEach((n) => { n.refusal = refusals.get(n.id); });
  res.render('whatsapp_numbers', {
    title: 'WhatsApp numbers', page: can(req, 'whatsapp') ? 'whatsapp' : 'wa_numbers', tab: 'numbers',
    isAdmin: can(req, 'whatsapp'), isHr: !can(req, 'whatsapp'), numbers,
    showOptOuts: can(req, 'whatsapp.optouts'), showSettings: can(req, 'settings'),
    users: await db.rows("SELECT id, name FROM users WHERE is_staff_role(role) ORDER BY name"),
    // Customer mobiles: only with the do-not-contact permission.
    optOuts: !can(req, 'whatsapp.optouts') ? [] : await db.rows('SELECT id, number, source, trigger_text FROM whatsapp_opt_outs ORDER BY id DESC LIMIT 200'),
    configured: Boolean(process.env.WA_INTERNAL_TOKEN),
    cloudConfigured: cloud.isConfigured(),
    hasCloudNumber: numbers.some((n) => n.provider === 'cloud'),
    isSuperAdmin: auth.isSuper(req.session.user),
  });
}));

const capOf = (v) => Math.min(Math.max(parseInt(v, 10) || 150, 1), 1000);

router.post('/numbers', numbersAdmin, handle(async (req, res) => {
  const label = clean(req.body.label, 60);
  if (!label) return done(req, res, 'error', 'Give the number a name.', NUMBERS);
  // The official number: one for now. Its key and ids come from the server's environment.
  if (req.body.provider === 'cloud') {
    if (!cloud.isConfigured()) return done(req, res, 'error', 'The official WhatsApp is not set up on this server yet (WA_CLOUD_* in the environment).', NUMBERS);
    if (await db.value("SELECT 1 FROM whatsapp_sessions WHERE provider = 'cloud' AND deleted_at IS NULL")) {
      return done(req, res, 'error', 'There is already an official number.', NUMBERS);
    }
    await db.query(
      `INSERT INTO whatsapp_sessions (label, provider, status, connected_at, daily_cap, created_by, updated_by)
       VALUES ($1,'cloud','connected',NOW(),$2,$3,$3)`, [label, capOf(req.body.daily_cap), req.session.user.id]);
    await auth.audit(req, 'whatsapp_number_add', `${label} (official)`);
    return done(req, res, 'success', 'Official number added. Choose which callers may use it.', NUMBERS);
  }
  await db.query('INSERT INTO whatsapp_sessions (label, daily_cap, created_by, updated_by) VALUES ($1,$2,$3,$3)',
    [label, capOf(req.body.daily_cap), req.session.user.id]);
  await auth.audit(req, 'whatsapp_number_add', label);
  done(req, res, 'success', 'Number added. Press "Link with QR" to connect a phone.', NUMBERS);
}));

router.post('/numbers/:id', numbersAdmin, handle(async (req, res) => {
  const id = idOf(req.params.id);
  const label = clean(req.body.label, 60);
  const userIds = [].concat(req.body.user_id || []).map(idOf).filter(Boolean);
  if (!label) return done(req, res, 'error', 'Give the number a name.', NUMBERS);
  await db.tx(async (client) => {
    const found = await client.query(
      'UPDATE whatsapp_sessions SET label = $2, daily_cap = $3, updated_at = NOW(), updated_by = $4 WHERE id = $1 AND deleted_at IS NULL',
      [id, label, capOf(req.body.daily_cap), req.session.user.id]);
    if (!found.rowCount) return;
    await client.query('DELETE FROM whatsapp_session_users WHERE session_id = $1', [id]);
    await client.query(
      `INSERT INTO whatsapp_session_users (session_id, user_id, created_by, updated_by)
       SELECT $1, u.id, $3, $3 FROM users u WHERE u.id = ANY($2::int[])`, [id, userIds, req.session.user.id]);
  });
  await auth.audit(req, 'whatsapp_number_update', `id=${id} users=${userIds.join(',')}`);
  done(req, res, 'success', 'Saved.', NUMBERS);
}));

router.get('/numbers/:id/link', numbersAdmin, handle(async (req, res) => {
  const number = await db.row('SELECT id, label FROM whatsapp_sessions WHERE id = $1 AND deleted_at IS NULL', [idOf(req.params.id)]);
  if (!number) return res.redirect(NUMBERS);
  res.render('whatsapp_link', { title: 'Link WhatsApp', page: can(req, 'whatsapp') ? 'whatsapp' : 'wa_numbers', number });
}));

// Polled by the link page.
router.get('/numbers/:id/state.json', numbersAdmin, async (req, res) => {
  try {
    const s = await wa.state(idOf(req.params.id));
    res.set('Cache-Control', 'no-store');
    res.json({ status: s.status, image: s.qr ? await QRCode.toDataURL(s.qr, { margin: 1, width: 280 }) : null });
  } catch (err) {
    res.status(502).json({ status: 'error', message: err.message });
  }
});

router.post('/numbers/:id/enabled', numbersAdmin, handle(async (req, res) => {
  const id = idOf(req.params.id);
  const on = req.body.enabled === '1';
  const found = await db.query('UPDATE whatsapp_sessions SET enabled = $2, updated_at = NOW(), updated_by = $3 WHERE id = $1 AND deleted_at IS NULL',
    [id, on, req.session.user.id]);
  if (!found.rowCount) return done(req, res, 'error', 'Number not found.', NUMBERS);
  await auth.audit(req, on ? 'whatsapp_number_on' : 'whatsapp_number_off', `id=${id}`);
  done(req, res, 'success', on ? 'Number switched on.' : 'Number switched off. Incoming messages are still saved.', NUMBERS);
}));

router.post('/numbers/:id/connect', numbersAdmin, handle(async (req, res) => {
  const id = idOf(req.params.id);
  try {
    const state = await wa.connect(id);
    await auth.audit(req, 'whatsapp_connect', `id=${id}`);
    if (state.status === 'connected') {
      return state.restrictionChecked
        ? done(req, res, 'success', 'Connected. The restriction status was updated.', NUMBERS)
        : done(req, res, 'error', 'Connected, but WhatsApp did not answer the restriction check.', NUMBERS);
    }
    res.redirect(`${NUMBERS}/${id}/link`);
  } catch (err) {
    done(req, res, 'error', err.message, NUMBERS);
  }
}));

router.post('/numbers/:id/logout', numbersAdmin, handle(async (req, res) => {
  const id = idOf(req.params.id);
  try {
    const r = await wa.logout(id);
    await auth.audit(req, 'whatsapp_logout', `id=${id}`);
    done(req, res, 'success', r.unlinkedOnPhone ? 'Logged out.' : 'Login removed here. Also remove it under "Linked devices" on the phone.', NUMBERS);
  } catch (err) {
    done(req, res, 'error', err.message, NUMBERS);
  }
}));

// History is kept, so a number is hidden rather than erased.
router.post('/numbers/:id/delete', numbersAdmin, handle(async (req, res) => {
  const id = idOf(req.params.id);
  const { status, provider } = await db.row('SELECT status, provider FROM whatsapp_sessions WHERE id = $1', [id]) || {};
  if (provider !== 'cloud') { // an official number has no phone to log out
    if (status === 'connected') return done(req, res, 'error', 'Log the phone out before removing the number.', NUMBERS);
    try {
      await wa.logout(id);
    } catch (err) {
      return done(req, res, 'error', `Not removed: ${err.message}`, NUMBERS);
    }
  }
  await db.query('UPDATE whatsapp_sessions SET deleted_at = NOW(), updated_by = $2 WHERE id = $1', [id, req.session.user.id]);
  await db.query('DELETE FROM whatsapp_session_users WHERE session_id = $1', [id]);
  await auth.audit(req, 'whatsapp_number_delete', `id=${id}`);
  done(req, res, 'success', 'Number removed.', NUMBERS);
}));

// Start fresh: copy every chat message into backup tables inside the database, then empty the chats.
// Numbers, templates, do-not-contact list, customers, calls and remarks are not touched. Super Admin only.
router.post('/history/clear', auth.requirePerm('wa_numbers.delete'), handle(async (req, res) => {
  if (!auth.isSuper(req.session.user)) return done(req, res, 'error', 'Only the Super Admin can clear the chat history.', NUMBERS);
  if (String(req.body.confirm || '').trim() !== 'CLEAR') return done(req, res, 'error', 'Type CLEAR to confirm. Nothing was deleted.', NUMBERS);
  const tag = new Date().toISOString().replace(/\D/g, '').slice(0, 14); // 20261219153000
  const out = await db.tx(async (c) => {
    await c.query(`CREATE TABLE whatsapp_messages_bak_${tag} AS SELECT * FROM whatsapp_messages`);
    await c.query(`CREATE TABLE whatsapp_webhook_events_bak_${tag} AS SELECT * FROM whatsapp_webhook_events`);
    const m = await c.query('DELETE FROM whatsapp_messages');
    await c.query('DELETE FROM whatsapp_webhook_events');
    return m.rowCount;
  });
  await auth.audit(req, 'whatsapp_history_clear', `messages=${out} backup=${tag}`);
  done(req, res, 'success', 'All WhatsApp chats cleared. A backup copy was kept in the database.', NUMBERS);
}));

router.post('/opt-outs', optOutsAdmin, handle(async (req, res) => {
  const number = normalizeNumber(req.body.number);
  if (!/^\d{8,15}$/.test(number)) return done(req, res, 'error', 'Enter a full mobile number.', NUMBERS);
  await db.query(
    `INSERT INTO whatsapp_opt_outs (number, source, created_by, updated_by) VALUES ($1,'manual',$2,$2)
     ON CONFLICT (number) DO NOTHING`, [number, req.session.user.id]);
  await auth.audit(req, 'whatsapp_optout_add', C.maskMobile(number));
  done(req, res, 'success', 'Added to the do-not-contact list.', NUMBERS);
}));

router.post('/opt-outs/:id/delete', optOutsAdmin, handle(async (req, res) => {
  await db.query('DELETE FROM whatsapp_opt_outs WHERE id = $1', [idOf(req.params.id)]);
  await auth.audit(req, 'whatsapp_optout_remove', `id=${req.params.id}`);
  done(req, res, 'success', 'Removed from the list.', NUMBERS);
}));

/* ------------------------------ templates (Super Admin) ------------------------------ */

const TEMPLATES = '/whatsapp/templates';

router.get('/templates', templatesAdmin, handle(async (req, res) => {
  res.render('whatsapp_templates', {
    title: 'WhatsApp templates', page: 'whatsapp', tab: 'templates', isAdmin: true,
    templates: await db.rows('SELECT * FROM whatsapp_templates ORDER BY name, language'),
    cloudConfigured: Boolean(cloud.isConfigured() && cloud.cfg().waba),
  });
}));

// Pull the templates the vendor has approved into our list. Read-only at the vendor.
// A template is taken only if it is plain text with numbered values ({{1}}, {{2}}…):
// those are the only ones our send can fill in.
function importable(t) {
  const comps = Array.isArray(t.components) ? t.components : [];
  const body = comps.find((c) => String(c.type).toUpperCase() === 'BODY');
  if (!body || !body.text || /\{\{\s*[^0-9\s}]/.test(body.text) || /\{\{\s*(?:[1-9]\d+|0)\s*\}\}/.test(body.text)) return null;
  for (const c of comps) {
    const type = String(c.type).toUpperCase();
    if (type === 'HEADER' && (String(c.format).toUpperCase() !== 'TEXT' || /\{\{/.test(c.text || ''))) return null;
    if (type === 'BUTTONS' && (c.buttons || []).some((b) => /\{\{/.test(b.url || ''))) return null;
  }
  const language = /^hi/i.test(t.language) ? 'hi' : /^en/i.test(t.language) ? 'en' : null;
  if (!language) return null;
  return { language, cloudLanguage: t.language, body: body.text.replace(/\{\{\s*([1-9])\s*\}\}/g, '{$1}') };
}

router.post('/templates/import', templatesAdmin, handle(async (req, res) => {
  let list;
  try {
    list = await cloud.listTemplates();
  } catch (err) {
    return done(req, res, 'error', err.message, TEMPLATES);
  }
  let added = 0; let already = 0; let skipped = 0;
  for (const t of list.filter((x) => String(x.status).toUpperCase() === 'APPROVED')) {
    const ok = /^[a-z0-9_]+$/.test(t.name || '') ? importable(t) : null;
    if (!ok) { skipped++; continue; }
    const out = await db.query(
      `INSERT INTO whatsapp_templates (name, language, body, cloud_name, cloud_language, created_by, updated_by)
       VALUES ($1,$2,$3,$1,$4,$5,$5) ON CONFLICT (name, language) DO NOTHING`,
      [t.name, ok.language, ok.body, ok.cloudLanguage, req.session.user.id]);
    if (out.rowCount) added++; else already++;
  }
  await auth.audit(req, 'whatsapp_template_import', `added=${added} already=${already} skipped=${skipped}`);
  done(req, res, 'success', `Imported ${added} from the vendor; ${already} already in the list; ${skipped} not imported (not plain text with numbered values).`, TEMPLATES);
}));

router.post(['/templates', '/templates/:id'], templatesAdmin, handle(async (req, res) => {
  const name = clean(req.body.name, 60);
  const body = clean(req.body.body, 1000);
  const language = req.body.language === 'hi' ? 'hi' : 'en';
  if (!name || !body) return done(req, res, 'error', 'A template needs a name and a message.', TEMPLATES);
  // The name Meta approved (letters, digits, underscore), for the official number. Empty = QR numbers only.
  const cloudName = clean(req.body.cloud_name, 80).toLowerCase() || null;
  if (cloudName && !/^[a-z0-9_]+$/.test(cloudName)) {
    return done(req, res, 'error', 'The official name can only have small letters, digits and underscores.', TEMPLATES);
  }
  const cloudLanguage = cloudName ? (clean(req.body.cloud_language, 10) || language) : null;
  try {
    if (req.params.id) {
      await db.query(
        `UPDATE whatsapp_templates SET name=$2, language=$3, body=$4, is_active=$5, cloud_name=$7, cloud_language=$8, updated_at=NOW(), updated_by=$6 WHERE id=$1`,
        [idOf(req.params.id), name, language, body, req.body.is_active === '1', req.session.user.id, cloudName, cloudLanguage]);
    } else {
      await db.query(
        'INSERT INTO whatsapp_templates (name, language, body, cloud_name, cloud_language, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$6)',
        [name, language, body, cloudName, cloudLanguage, req.session.user.id]);
    }
  } catch (err) {
    if (err.code !== '23505') throw err;
    return done(req, res, 'error', 'A template with this name and language already exists.', TEMPLATES);
  }
  await auth.audit(req, 'whatsapp_template_save', `${name} (${language})`);
  done(req, res, 'success', 'Template saved.', TEMPLATES);
}));

router.post('/templates/:id/delete', templatesAdmin, handle(async (req, res) => {
  await db.query('DELETE FROM whatsapp_templates WHERE id = $1', [idOf(req.params.id)]);
  await auth.audit(req, 'whatsapp_template_delete', `id=${req.params.id}`);
  done(req, res, 'success', 'Template removed.', TEMPLATES);
}));

module.exports = router;
