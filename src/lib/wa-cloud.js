'use strict';

// Official WhatsApp (Cloud API) through the vendor. Everything it needs comes from the
// server's environment, nothing is stored in the database:
//
//   WA_CLOUD_API_KEY          the vendor's API key
//   WA_CLOUD_PHONE_NUMBER_ID  our registered number's id (used for sending)
//   WA_CLOUD_WEBHOOK_SECRET   32+ random characters; part of the webhook address
//   WA_CLOUD_BASE_URL         default https://omni.yourbulksms.com
//   WA_CLOUD_VERSION          default v23.0
//   WA_CLOUD_WABA_ID          only for listing templates

const cfg = () => ({
  key: process.env.WA_CLOUD_API_KEY || '',
  phoneId: process.env.WA_CLOUD_PHONE_NUMBER_ID || '',
  waba: process.env.WA_CLOUD_WABA_ID || '',
  version: process.env.WA_CLOUD_VERSION || 'v23.0',
  base: (process.env.WA_CLOUD_BASE_URL || 'https://omni.yourbulksms.com').replace(/\/+$/, ''),
  secret: process.env.WA_CLOUD_WEBHOOK_SECRET || '',
});

const isConfigured = () => {
  const c = cfg();
  return Boolean(c.key && c.phoneId);
};

class CloudError extends Error {
  constructor(status, message, code = null) { super(message); this.status = status; this.code = code; }
}

// Meta's error codes, in words a caller understands.
const REASONS = {
  131047: 'The 24-hour chat window is closed. Send an approved template instead.',
  131026: 'This number could not receive the message (is it on WhatsApp?).',
  131030: 'This number is not allowed in the test list.',
  131049: 'WhatsApp did not deliver this message to protect the customer experience. Try again later.',
  132000: 'The template needs a different number of values.',
  132001: 'This template does not exist or is not approved yet.',
  130429: 'Too many messages were sent too fast. Wait a little.',
  131056: 'Too many messages to this customer. Wait a little.',
};

async function call(method, path, body, timeout = 20_000) {
  const c = cfg();
  if (!c.key) throw new CloudError(503, 'The official WhatsApp is not set up on this server (WA_CLOUD_API_KEY).');
  let res;
  try {
    res = await fetch(`${c.base}${path}`, {
      method,
      headers: {
        // The vendor's document shows both; sending both is harmless.
        authorization: `Bearer ${c.key}`,
        'x-api-key': c.key,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new CloudError(502, err.name === 'TimeoutError'
      ? 'WhatsApp took too long. Check the chat before sending again.'
      : 'Could not reach the WhatsApp provider.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error || json.isValid === false || json.success === false) {
    const e = json.error || (Array.isArray(json.response) ? json.response[0] : null) || {};
    const code = e.code ?? e.statusCode ?? null;
    throw new CloudError(res.ok ? 502 : res.status, REASONS[code] || e.error_user_msg || e.message || e.status || `The WhatsApp provider answered ${res.status}.`, code);
  }
  return json;
}

// The vendor's answer should carry Meta's `messages: [{ id }]`; tolerate close variants.
function messageIdOf(json) {
  return json?.messages?.[0]?.id || json?.response?.messages?.[0]?.id || json?.messageId || json?.id || null;
}

async function sendText(to, text) {
  const c = cfg();
  const json = await call('POST', `/${c.version}/${c.phoneId}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text },
  });
  const id = messageIdOf(json);
  if (!id) throw new CloudError(502, 'WhatsApp did not confirm the message.');
  return id;
}

// params: the values for {{1}}, {{2}} … in order.
async function sendTemplate(to, name, language, params = []) {
  const c = cfg();
  const json = await call('POST', `/${c.version}/${c.phoneId}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
    template: {
      name, language: { code: language },
      components: params.length
        ? [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) }]
        : [],
    },
  });
  const id = messageIdOf(json);
  if (!id) throw new CloudError(502, 'WhatsApp did not confirm the message.');
  return id;
}

async function listTemplates() {
  const c = cfg();
  if (!c.waba) throw new CloudError(503, 'WA_CLOUD_WABA_ID is not set.');
  return (await call('GET', `/${c.version}/${c.waba}/message_templates`)).data || [];
}

module.exports = { cfg, isConfigured, REASONS, CloudError, sendText, sendTemplate, listTemplates };
