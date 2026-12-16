'use strict';

// Read-only check of the official WhatsApp setup. Sends nothing to anyone.
//   node scripts/wa-cloud-check.js
// Needs WA_CLOUD_API_KEY, WA_CLOUD_PHONE_NUMBER_ID and WA_CLOUD_WABA_ID in the environment / .env.

require('dotenv').config();
const cloud = require('../src/lib/wa-cloud');

(async () => {
  const c = cloud.cfg();
  const mask = (s) => (s ? `${s.slice(0, 4)}…(${s.length} chars)` : 'MISSING');
  console.log('API key        :', mask(c.key));
  console.log('Phone number id:', c.phoneId || 'MISSING');
  console.log('WABA id        :', c.waba || 'MISSING');
  console.log('Base URL       :', `${c.base}/${c.version}`);
  console.log('Webhook secret :', c.secret.length >= 32 ? 'ok (32+ chars)' : 'MISSING or too short (needs 32+)');
  if (!c.key || !c.waba) process.exit(1);
  const list = await cloud.listTemplates();
  console.log(`\n${list.length} template(s) at the vendor:`);
  for (const t of list) console.log(` - ${t.name} [${t.language}] ${t.status} ${t.category || ''}`);
})().catch((e) => { console.error('✗', e.message); process.exit(1); });
