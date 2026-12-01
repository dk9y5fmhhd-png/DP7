'use strict';

/* Firebase Cloud Messaging, HTTP v1 API — no extra packages.

   The service-account key (pasted in Settings → Notifications, stored
   encrypted) signs a short JWT; Google swaps it for an access token, which is
   cached until shortly before it expires. Messages go one token at a time.

   FCM_API_BASE and GOOGLE_TOKEN_URL can point elsewhere for tests. */

const crypto = require('crypto');

const apiBase = () => (process.env.FCM_API_BASE || 'https://fcm.googleapis.com').replace(/\/+$/, '');
const tokenUrl = () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';

// Base64url of a string, an object (as JSON) or raw bytes (the signature).
const b64url = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)))
  .toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** Checks a pasted service-account JSON; returns the parts we use, or throws. */
function parseServiceAccount(text) {
  let sa;
  try { sa = JSON.parse(String(text || '')); } catch { throw new Error('The service-account key is not valid JSON.'); }
  if (!sa || sa.type !== 'service_account' || !sa.client_email || !sa.private_key || !sa.project_id) {
    throw new Error('That is not a Firebase service-account key (needs type, project_id, client_email, private_key).');
  }
  try { crypto.createPrivateKey(sa.private_key); } catch { throw new Error('The private_key in the service-account key cannot be read.'); }
  return { project_id: sa.project_id, client_email: sa.client_email, private_key: sa.private_key };
}

let cached = { email: '', token: '', until: 0 };

async function accessToken(sa) {
  if (cached.email === sa.client_email && cached.token && Date.now() < cached.until) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: tokenUrl(),
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key);
  const res = await fetch(tokenUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${b64url(signature)}`,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.access_token) throw new Error(`Google sign-in for FCM failed (${res.status}).`);
  cached = { email: sa.client_email, token: out.access_token, until: Date.now() + (Number(out.expires_in || 3600) - 120) * 1000 };
  return cached.token;
}

/**
 * Sends one push. Returns 'sent', 'gone' (token no longer valid — delete it)
 * or throws on any other failure.
 */
async function send(sa, token, { title, body, link }) {
  const res = await fetch(`${apiBase()}/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await accessToken(sa)}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body },
        data: { link: link || '/' },
        webpush: { fcm_options: { link: link || '/' } },
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return 'sent';
  const err = await res.json().catch(() => ({}));
  const code = (err.error && (err.error.details || []).map((d) => d.errorCode).find(Boolean)) || err.error?.status || '';
  // Only a token Google says is unregistered is dropped; a 400 can also mean a
  // badly built message, and must not cost a working device its push.
  if (res.status === 404 || code === 'UNREGISTERED') return 'gone';
  throw new Error(`FCM refused the message (${res.status} ${code}).`);
}

function resetCache() { cached = { email: '', token: '', until: 0 }; }

module.exports = { parseServiceAccount, send, resetCache };
