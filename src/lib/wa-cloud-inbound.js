'use strict';

// What the vendor posts to our webhook (Meta's standard shape):
//   entry[].changes[].value.messages[]  a customer wrote to us
//   entry[].changes[].value.statuses[]  sent / delivered / read / failed for something we sent
// Everything is logged first, then saved. A redelivery changes nothing.

const db = require('../db');
const { isOptOutMessage } = require('../wa/opt-out');
const { maskNumber } = require('./phone');

const RANK = { sent: 2, delivered: 3, read: 4 };
const digits = (v) => String(v || '').replace(/\D/g, '');

// A status can arrive before our own row exists (we save it right after the send returns).
const pending = new Map();
const MAX_PENDING = 200;

async function cloudSession() {
  return db.row(`SELECT id FROM whatsapp_sessions WHERE provider = 'cloud' AND deleted_at IS NULL ORDER BY id LIMIT 1`);
}

// What to keep of an incoming message, or null for noise (reactions).
function describe(m) {
  const media = (t) => ({ body: m[t]?.caption ?? m[t]?.filename ?? null, mediaType: t });
  switch (m.type) {
    case 'text': return { body: m.text?.body ?? null, mediaType: null };
    case 'button': return { body: m.button?.text ?? null, mediaType: null };
    case 'interactive':
      return { body: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null, mediaType: null };
    case 'image': case 'video': case 'document': return media(m.type);
    case 'audio': case 'sticker': return { body: null, mediaType: m.type };
    case 'reaction': case 'unsupported': return null;
    default: return { body: null, mediaType: 'other' };
  }
}

async function notifyCaller(customerId, body) {
  const c = await db.row('SELECT id, username, assigned_to, vip_category FROM customers WHERE id = $1', [customerId]);
  if (!c || !c.assigned_to) return;
  const V = require('./vip-access');
  if (!V.canSee(await V.viewer({ id: c.assigned_to }), c)) return;
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  await require('./notify').notify({
    userIds: [c.assigned_to], kind: 'whatsapp_reply',
    title: `WhatsApp reply from ${c.username}`,
    body: text ? (text.length > 90 ? `${text.slice(0, 90)}…` : text) : 'Sent a message.',
    link: `/whatsapp/customer/${encodeURIComponent(c.username)}`,
  });
}

async function saveIncoming(sessionId, m) {
  const number = digits(m.from);
  const d = describe(m);
  if (!number || !m.id || !d) return;
  const customerId = await db.value(
    `SELECT id FROM customers WHERE RIGHT(regexp_replace(mobile, '\\D', '', 'g'), 10) = RIGHT($1, 10)
      ORDER BY last_deposit DESC NULLS LAST, id DESC LIMIT 1`, [number]);
  const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
  const saved = await db.query(
    `INSERT INTO whatsapp_messages
       (session_id, customer_id, direction, remote_jid, number, conversation_key, body, media_type, provider_message_id, message_at)
     VALUES ($1,$2,'in',$3,$4,$4,$5,$6,$7,$8) ON CONFLICT (session_id, provider_message_id) DO NOTHING`,
    [sessionId, customerId, `${number}@c.us`, number, d.body, d.mediaType, m.id, at]);
  if (saved.rowCount && customerId) await notifyCaller(customerId, d.body).catch(() => null);
  if (isOptOutMessage(d.body)) {
    await db.query(
      `INSERT INTO whatsapp_opt_outs (number, source, trigger_text) VALUES ($1,'reply',$2) ON CONFLICT (number) DO NOTHING`,
      [number, String(d.body).slice(0, 200)]);
  }
}

// Statuses repeat and arrive out of order, so they only ever move up. A refusal is
// recorded only for a message that has not been delivered yet.
async function applyStatus(sessionId, s) {
  if (!s?.id) return false;
  if (s.status === 'failed') {
    const code = String(s.errors?.[0]?.code ?? '').slice(0, 64);
    const r = await db.query(
      `UPDATE whatsapp_messages SET delivery_status = 0, delivery_error = $3, updated_at = NOW()
        WHERE session_id = $1 AND provider_message_id = $2 AND direction = 'out' AND delivery_status IN (1, 2)`,
      [sessionId, s.id, code || null]);
    return r.rowCount > 0;
  }
  const rank = RANK[s.status];
  if (!rank) return true; // e.g. "deleted": nothing to record
  const r = await db.query(
    `UPDATE whatsapp_messages SET delivery_status = $1, delivery_error = NULL, updated_at = NOW()
      WHERE session_id = $2 AND provider_message_id = $3 AND direction = 'out' AND delivery_status < $1 AND delivery_status > 0`,
    [rank, sessionId, s.id]);
  // Did the row exist at all? (an update that changed nothing may just be a repeat)
  return r.rowCount > 0 || Boolean(await db.value(
    `SELECT 1 FROM whatsapp_messages WHERE session_id = $1 AND provider_message_id = $2`, [sessionId, s.id]));
}

async function applyPending(sessionId, messageId) {
  const key = `${sessionId}:${messageId}`;
  const list = pending.get(key);
  if (!list) return;
  pending.delete(key);
  for (const s of list) await applyStatus(sessionId, s);
}

async function process(sessionId, payload) {
  const values = [];
  for (const entry of payload?.entry || []) for (const ch of entry.changes || []) if (ch.value) values.push(ch.value);
  if (!values.length && (payload?.messages || payload?.statuses)) values.push(payload);
  for (const v of values) {
    for (const m of v.messages || []) await saveIncoming(sessionId, m);
    for (const s of v.statuses || []) {
      if (!(await applyStatus(sessionId, s))) {
        const key = `${sessionId}:${s.id}`;
        pending.set(key, [...(pending.get(key) || []), s]);
        if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
      }
    }
  }
}

// Log, then save. Never throws: the vendor must get its answer either way.
async function handle(payload) {
  const session = await cloudSession();
  const ev = await db.row(
    'INSERT INTO whatsapp_webhook_events (session_id, payload) VALUES ($1,$2) RETURNING id',
    [session ? session.id : null, JSON.stringify(payload ?? {})]);
  if (!session) {
    await db.query('UPDATE whatsapp_webhook_events SET error = $2 WHERE id = $1', [ev.id, 'no official number is set up']);
    return { ok: false };
  }
  try {
    await process(session.id, payload);
    await db.query('UPDATE whatsapp_webhook_events SET processed_at = NOW() WHERE id = $1', [ev.id]);
    return { ok: true };
  } catch (err) {
    console.error(`[wa-cloud] webhook ${ev.id} failed: ${err.message}`);
    await db.query('UPDATE whatsapp_webhook_events SET error = $2 WHERE id = $1', [ev.id, String(err.message).slice(0, 500)]);
    return { ok: false };
  }
}

module.exports = { handle, applyPending, applyStatus, describe, maskNumber };
