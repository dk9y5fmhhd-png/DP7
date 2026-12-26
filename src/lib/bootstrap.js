'use strict';

// Startup bootstrap — har deploy par tables/settings khud check ho jaate hain.
// Isse "relation does not exist" wali dikkat khatam ho jaati hai; Console me
// npm run migrate chalane ki zaroorat nahi padti.

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const db = require('../db');

const DEFAULT_SETTINGS = {
  active_window_days: 7,
  retention_lookback_weeks: 7,
  cohort_daily_min: 6,
  cohort_byweekly_min: 2,
  cohort_weekly_min: 0.75,
  delete_pin: '969696',
  site_name: 'DP7',
  default_language: 'en',
  site_tagline: 'Client deposit tracking & retention',
  // ---- retention CRM (spec) ----
  inactive_days: 7,
  new_inactive_days: 2, // a new client with no second deposit by then → Inactive
  recent_inactive_days: 14,
  vip_min_count: 100, // Office Users: 100 successful deposits (customers already there stay)
  vip_premium_count: 150,
  vip_high_count: 200,
  // ---- login approval (Settings → Security) ----
  require_login_approval: true,
  login_approvers: 'both', // 'super_admin' or 'both' (HR and Super Admin)
  approval_ttl_minutes: 5,
};

async function run() {
  const root = path.join(__dirname, '..', '..', 'db');
  for (const f of ['schema.sql', 'schema-v3.sql', 'schema-v3.2.sql', 'schema-v3.4.sql', 'schema-v3.5.sql', 'schema-v3.8.sql', 'schema-v3.8.1.sql', 'schema-v3.9.sql', 'schema-v4.1.sql', 'schema-v4.2.sql', 'schema-v4.3.sql', 'schema-v4.4.sql', 'schema-v4.5.sql', 'schema-v4.8.sql', 'schema-v4.9.sql', 'schema-v5.0.sql', 'schema-v5.1.sql', 'schema-v5.2.sql', 'schema-v5.3.sql', 'schema-v5.4.sql', 'schema-v5.5.sql', 'schema-v5.6.sql', 'schema-v5.7.sql', 'schema-v5.8.sql', 'schema-v5.9.sql', 'schema-v6.0.sql', 'schema-v6.1.sql', 'schema-v6.2.sql', 'schema-v6.3.sql', 'schema-v6.4.sql', 'schema-v6.5.sql', 'schema-v6.6.sql', 'schema-v6.7.sql', 'schema-v6.8.sql', 'schema-v6.9.sql', 'schema-v6.10.sql']) {
    const file = path.join(root, f);
    if (!fs.existsSync(file)) continue;
    await db.query(fs.readFileSync(file, 'utf8'));
    console.log('✓ schema applied:', f);
  }

  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await db.query(
      'INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING',
      [k, JSON.stringify(v)]
    );
  }

  const levels = Number(await db.value('SELECT COUNT(*)::int FROM levels'));
  if (levels === 0) {
    const bands = [
      ['Level 1', 0, 1000, 1], ['Level 2', 1001, 10000, 2], ['Level 3', 10001, 20000, 3],
      ['Level 4', 20001, 50000, 4], ['Level 5', 50001, null, 5],
    ];
    for (const [name, min, max, sort] of bands) {
      await db.query('INSERT INTO levels (name, min_amount, max_amount, sort) VALUES ($1,$2,$3,$4)', [name, min, max, sort]);
    }
    console.log('✓ level bands seeded');
  }

  const admins = Number(await db.value("SELECT COUNT(*)::int FROM users WHERE role = 'super_admin'"));
  if (admins === 0) {
    const loginId = (process.env.SEED_ADMIN_LOGIN || 'admin').trim();
    const password = process.env.SEED_ADMIN_PASSWORD || 'admin123';
    await db.query(
      `INSERT INTO users (name, login_id, password_hash, role, page_access)
       VALUES ($1,$2,$3,'super_admin','{}') ON CONFLICT (login_id) DO NOTHING`,
      ['Super Admin', loginId, await bcrypt.hash(password, 10)]
    );
    console.log(`✓ super admin "${loginId}" created`);
  }

  // deposits se customer master sync (idempotent, sasta)
  try {
    const r = await require('./customers').syncCustomers();
    console.log(`✓ customers synced: ${r.total} total, ${r.created} new, ${r.updated} updated`);
  } catch (err) {
    console.log('[bootstrap] customer sync skip:', err.message);
  }

  console.log('✓ bootstrap complete');
}

// Server start hone se pehle chalao, par failure par server band na ho.
async function start() {
  try {
    await run();
  } catch (err) {
    console.error('[bootstrap] fail:', err.message);
    console.error('[bootstrap] Console me `node scripts/migrate.js` chalayein.');
  }
}

module.exports = { run, start };

