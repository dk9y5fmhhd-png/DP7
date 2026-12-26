'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');

const DEFAULT_LEVELS = [
  { name: 'Level 1', min: 0, max: 1000, sort: 1 },
  { name: 'Level 2', min: 1001, max: 10000, sort: 2 },
  { name: 'Level 3', min: 10001, max: 20000, sort: 3 },
  { name: 'Level 4', min: 20001, max: 50000, sort: 4 },
  { name: 'Level 5', min: 50001, max: null, sort: 5 },
];

const DEFAULT_SETTINGS = {
  active_window_days: 7,
  retention_lookback_weeks: 7,
  cohort_daily_min: 6, // 7 is impossible over a 7 week window, so the daily band starts at 6
  cohort_byweekly_min: 2,
  cohort_weekly_min: 0.75,
  delete_pin: '969696',
  site_name: 'DP7',
  default_language: 'en',
  site_tagline: 'Client deposit tracking & retention',
  // retention CRM (spec) — 7-din rule, VIP by count, priority
  inactive_days: 7,
  new_inactive_days: 2,
  recent_inactive_days: 14,
  vip_min_count: 100,
  vip_premium_count: 150,
  vip_high_count: 200,
};

async function main() {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  console.log('→ applying schema…');
  await pool.query(schema);

  for (const [file, label] of [
    ['schema-v3.sql', 'schema v3 (customers, calls, txn status)'],
    ['schema-v3.2.sql', 'schema v3.2 (deposit count support)'],
    ['schema-v3.4.sql', 'schema v3.4 (upload batch protection)'],
    ['schema-v3.5.sql', 'schema v3.5 (purana unique index cleanup)'],
    ['schema-v3.8.sql', 'schema v3.8 (follow-up scheduling)'],
    ['schema-v3.8.1.sql', 'schema v3.8.1 (purane follow-up dates fix)'],
    ['schema-v3.9.sql', 'schema v3.9 (admin-approved login)'],
    ['schema-v4.1.sql', 'schema v4.1 (daily target + progress)'],
    ['schema-v4.2.sql', 'schema v4.2 (auto-split + caller load)'],
    ['schema-v4.3.sql', 'schema v4.3 (retention cadence)'],
    ['schema-v4.4.sql', 'schema v4.4 (excel assignment)'],
    ['schema-v4.5.sql', 'schema v4.5 (registered IDs follow-up)'],
    ['schema-v4.8.sql', 'schema v4.8 (separate no-deposit / deposited targets)'],
    ['schema-v4.9.sql', 'schema v4.9 (no-deposit pipeline + remark log)'],
    ['schema-v5.0.sql', 'schema v5.0 (TeleCMI + WhatsApp)'],
    ['schema-v5.1.sql', 'schema v5.1 (HR role)'],
    ['schema-v5.2.sql', 'schema v5.2 (every deposit row counts)'],
    ['schema-v5.3.sql', 'schema v5.3 (notifications + push tokens)'],
    ['schema-v5.4.sql', 'schema v5.4 (roles and permissions)'],
    ['schema-v5.5.sql', 'schema v5.5 (access through roles only)'],
    ['schema-v5.6.sql', 'schema v5.6 (more than one role per person)'],
    ['schema-v5.7.sql', 'schema v5.7 (permissions per page action)'],
    ['schema-v5.8.sql', 'schema v5.8 (dashboard sections)'],
    ['schema-v5.9.sql', 'schema v5.9 (Office Users start at 26 deposits)'],
    ['schema-v6.0.sql', 'schema v6.0 (indexes for the remark search)'],
    ['schema-v6.1.sql', 'schema v6.1 (HR manages TeleCMI IDs)'],
    ['schema-v6.2.sql', 'schema v6.2 (Performance Report for callers)'],
    ['schema-v6.3.sql', 'schema v6.3 (Blacklist and Wrong Number)'],
    ['schema-v6.4.sql', 'schema v6.4 (withdrawals and finance)'],
    ['schema-v6.5.sql', 'schema v6.5 (Office Users start at 100 deposits)'],
    ['schema-v6.6.sql', 'schema v6.6 (transfer to the language caller)'],
    ['schema-v6.7.sql', 'schema v6.7 (official WhatsApp numbers)'],
    ['schema-v6.8.sql', 'schema v6.8 (reassign from Office Users)'],
    ['schema-v6.9.sql', 'schema v6.9 (WhatsApp Support role)'],
    ['schema-v6.10.sql', 'schema v6.10 (switch a WhatsApp number off)'],
  ]) {
    const p2 = path.join(__dirname, '..', 'db', file);
    if (!fs.existsSync(p2)) continue;
    console.log(`→ applying ${label}…`);
    await pool.query(fs.readFileSync(p2, 'utf8'));
  }

  // Level bands (only seed when the table is empty, so edits are never overwritten)
  const levelCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM levels')).rows[0].c);
  if (levelCount === 0) {
    console.log('→ seeding level bands…');
    for (const l of DEFAULT_LEVELS) {
      await pool.query(
        'INSERT INTO levels (name, min_amount, max_amount, sort) VALUES ($1,$2,$3,$4)',
        [l.name, l.min, l.max, l.sort]
      );
    }
  } else {
    console.log(`→ levels already present (${levelCount}), left untouched`);
  }

  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING',
      [key, JSON.stringify(val)]
    );
  }
  console.log('→ settings ensured');

  // First super admin. Change the password right after the first login.
  const loginId = (process.env.SEED_ADMIN_LOGIN || 'admin').trim();
  const password = process.env.SEED_ADMIN_PASSWORD || 'admin123';
  const existing = await pool.query('SELECT id FROM users WHERE login_id = $1', [loginId]);

  if (existing.rowCount === 0) {
    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      `INSERT INTO users (name, login_id, password_hash, role, page_access)
       VALUES ($1,$2,$3,'super_admin','{}')`,
      ['Super Admin', loginId, hash]
    );
    console.log(`→ created super admin "${loginId}" (password: ${password}) — change it after login`);
  } else {
    console.log(`→ super admin "${loginId}" already exists, password left unchanged`);
  }

  // customers master ko deposits se sync karo (idempotent)
  try {
    const C = require('../src/lib/customers');
    const r = await C.syncCustomers();
    console.log(`→ customers synced: ${r.total} total, ${r.created} new, ${r.updated} updated`);
  } catch (err) {
    console.log('→ customer sync skip:', err.message);
  }

  console.log('✓ migrate complete');
  await pool.end();
}

main().catch((err) => {
  console.error('✗ migrate failed:', err.message);
  console.error(err);
  process.exit(1);
});

