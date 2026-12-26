'use strict';

// Sending from an official (cloud) number. The same rules as the QR numbers (do-not-contact,
// duplicate, daily limit) plus the WhatsApp rule: free text only inside 24 hours after the
// customer last wrote, otherwise an approved template.

const db = require('../db');
const cloud = require('./wa-cloud');
const inbound = require('./wa-cloud-inbound');
const { normalizeNumber } = require('./phone');
const { blockedReason } = require('../wa/service');

const WINDOW_HOURS = 24;

// Is the 24-hour window open for this customer on this number?
async function windowOpen(sessionId, number) {
  return Boolean(await db.value(
    `SELECT 1 FROM whatsapp_messages WHERE session_id = $1 AND number = $2 AND direction = 'in'
        AND message_at >= NOW() - make_interval(hours => $3) LIMIT 1`, [sessionId, number, WINDOW_HOURS]));
}

// input: { to, text, template?: { name, language, params }, customerId, sentBy, sentByName }
async function send(sessionId, input) {
  const session = await db.row(
    `SELECT id, daily_cap, enabled FROM whatsapp_sessions WHERE id = $1 AND provider = 'cloud' AND deleted_at IS NULL`, [sessionId]);
  if (!session) throw new cloud.CloudError(404, 'WhatsApp number not found.');
  if (!session.enabled) throw new cloud.CloudError(409, 'This WhatsApp number is switched off.');
  if (!cloud.isConfigured()) throw new cloud.CloudError(503, 'The official WhatsApp is not set up on this server.');

  const to = normalizeNumber(input.to);
  const text = String(input.text || '').trim();
  if (!/^\d{8,15}$/.test(to)) throw new cloud.CloudError(400, 'This mobile number looks incomplete.');
  if (!text || text.length > 4000) throw new cloud.CloudError(400, 'A message needs 1 to 4000 characters.');

  const blocked = await blockedReason(to);
  if (blocked) throw new cloud.CloudError(409, blocked);

  if (!input.template && !(await windowOpen(session.id, to))) {
    throw new cloud.CloudError(409, 'The 24-hour chat window is closed. Send an approved template instead.', 131047);
  }
  if (!input.isReply && await db.value(
    `SELECT 1 FROM whatsapp_messages WHERE direction = 'out' AND number = $1 AND body = $2
       AND delivery_status > 0 AND message_at >= NOW() - INTERVAL '24 hours' LIMIT 1`, [to, text])) {
    throw new cloud.CloudError(409, 'The same message already went to this contact in the last 24 hours.');
  }
  const sentToday = await db.value(
    `SELECT COUNT(*)::int FROM whatsapp_messages WHERE session_id = $1 AND direction = 'out'
       AND message_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [session.id]);
  if (sentToday >= session.daily_cap) {
    throw new cloud.CloudError(429, `Daily limit reached for this number (${session.daily_cap}). It resets at 00:00 UTC.`);
  }

  const providerId = input.template
    ? await cloud.sendTemplate(to, input.template.name, input.template.language, input.template.params || [])
    : await cloud.sendText(to, text);

  await db.query(
    `INSERT INTO whatsapp_messages
       (session_id, customer_id, direction, remote_jid, number, conversation_key, body, provider_message_id,
        delivery_status, message_at, sent_by, sent_by_name, template_name, created_by, updated_by)
     VALUES ($1,$2,'out',$3,$4,$4,$5,$6,1,NOW(),$7,$8,$9,$7,$7)
     ON CONFLICT (session_id, provider_message_id) DO NOTHING`,
    [session.id, input.customerId || null, `${to}@c.us`, to, text, providerId, input.sentBy || null,
      input.sentByName || null, input.template ? input.template.name : null]);
  await inbound.applyPending(session.id, providerId);
  return { messageId: providerId };
}

module.exports = { send, windowOpen, WINDOW_HOURS };
