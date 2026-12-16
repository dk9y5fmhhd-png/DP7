'use strict';

// The vendor's webhook for the official WhatsApp number. Mounted before sessions and
// CSRF: the caller is the vendor's server, identified by the secret in the address.
//   https://<our site>/wa-cloud/webhook/<WA_CLOUD_WEBHOOK_SECRET>

const express = require('express');
const crypto = require('crypto');
const inbound = require('../lib/wa-cloud-inbound');

const router = express.Router();
const LIMIT_PER_MINUTE = 3000;
let windowStart = Date.now();
let seen = 0;

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
function tokenMatches(sent) {
  const secret = process.env.WA_CLOUD_WEBHOOK_SECRET || '';
  return secret.length >= 32 && crypto.timingSafeEqual(digest(sent), digest(secret));
}

// Meta-style handshake, in case the vendor forwards it.
router.get('/webhook/:token', (req, res) => {
  if (!tokenMatches(req.params.token)) return res.status(404).end();
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.challenge']) {
    return res.type('text/plain').send(String(req.query['hub.challenge']));
  }
  res.json({ ok: true });
});

router.post(
  '/webhook/:token',
  (req, res, next) => {
    if (Date.now() - windowStart > 60_000) { windowStart = Date.now(); seen = 0; }
    if (++seen > LIMIT_PER_MINUTE) return res.status(429).json({ status: 'error' });
    next();
  },
  express.json({ limit: '256kb' }),
  async (req, res) => {
    if (!tokenMatches(req.params.token)) return res.status(404).json({ status: 'error' });
    await inbound.handle(req.body && typeof req.body === 'object' ? req.body : {});
    res.json({ status: 'ok' });
  }
);

module.exports = router;
