'use strict';

/* Office Users start at 100 successful deposits.

   - Customers already in Office Users stay exactly as they are (same tier,
     same Office caller), even with fewer than 100 deposits.
   - A customer below 100 stays with their own caller.
   - At 100 they become Office Users and go to the Office staff automatically.
   - Premium VIP starts at 150 and High Value at 200.
   - The stored numbers move once, from the old defaults, and never again.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 node tests/office-limit.js */

require('dotenv').config();

if (!/\/dp7_(t|e2e|test)[a-z0-9_]*(\?|$)/i.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: point DATABASE_URL at a throwaway test database (dp7_t…).');
  process.exit(2);
}

const fs = require('fs');
const path = require('path');
const db = require('../src/db');
const C = require('../src/lib/customers');

const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};

const NAMES = ['ol_old_vip', 'ol_old_prem', 'ol_new99', 'ol_new100', 'ol_new149', 'ol_new150', 'ol_new200', 'ol_old_high'];

async function main() {
  const bcrypt = require('bcryptjs');
  const cleanup = async () => {
    await db.query('DELETE FROM deposits WHERE username = ANY($1)', [NAMES]);
    await db.query('DELETE FROM customers WHERE username = ANY($1)', [NAMES]);
    await db.query("DELETE FROM users WHERE login_id IN ('t_ol_caller','t_ol_office')");
  };
  await cleanup();

  console.log('--- the numbers');
  const cfg = await C.thresholds();
  check('Office starts at 100, Premium at 150, High Value at 200', cfg.vip_min === 100 && cfg.vip_premium_min === 150 && cfg.vip_high_min === 200,
    `${cfg.vip_min}/${cfg.vip_premium_min}/${cfg.vip_high_min}`);
  check('99 is normal, 100 is VIP', C.vipForCount(99, cfg) === 'normal' && C.vipForCount(100, cfg) === 'vip');
  check('149 is VIP, 150 Premium, 199 Premium, 200 High Value',
    C.vipForCount(149, cfg) === 'vip' && C.vipForCount(150, cfg) === 'premium_vip'
    && C.vipForCount(199, cfg) === 'premium_vip' && C.vipForCount(200, cfg) === 'high_value_vip');

  console.log('--- a sync with real customers');
  const hash = await bcrypt.hash('test1234', 10);
  const mk = (name, login, access) => db.row(
    `INSERT INTO users (name, login_id, password_hash, role, page_access, require_approval)
     VALUES ($1, $2, $3, 'admin', $4, FALSE) RETURNING id`, [name, login, hash, access]);
  const caller = await mk('T OL Caller', 't_ol_caller', ['all']);
  const office = await mk('T OL Office', 't_ol_office', ['all', 'vip_customers', 'premium_vip', 'high_value']);

  const exists = async (username, category, assignee, deposits) => {
    await db.query(
      `INSERT INTO customers (username, mobile, status, vip_category, assigned_to, deposit_count, first_deposit, last_deposit)
       VALUES ($1, '9876543210', 'active', 'normal', $2, $3, CURRENT_DATE - 60, CURRENT_DATE - 1)`, [username, assignee, deposits]);
    if (category !== 'normal') await db.query('UPDATE customers SET vip_category = $2 WHERE username = $1', [username, category]);
  };
  const dep = (u, n) => db.query(
    `INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count)
     VALUES (CURRENT_DATE - 1, $1, '9876543210', 1000, 'successful', $2)`, [u, n]);

  // Already in Office Users before the change — with fewer than 100 deposits.
  await exists('ol_old_vip', 'vip', office.id, 30);
  await dep('ol_old_vip', 30);
  await exists('ol_old_prem', 'premium_vip', office.id, 60);
  await dep('ol_old_prem', 60);
  await exists('ol_old_high', 'high_value_vip', office.id, 105);
  await dep('ol_old_high', 105);
  // With callers, on their way.
  for (const [u, n] of [['ol_new99', 99], ['ol_new100', 100], ['ol_new149', 149], ['ol_new150', 150], ['ol_new200', 200]]) {
    await exists(u, 'normal', caller.id, n - 1);
    await dep(u, n);
  }

  await C.syncCustomers();
  const get = (u) => db.row('SELECT vip_category, assigned_to FROM customers WHERE username = $1', [u]);

  let r = await get('ol_old_vip');
  check('already Office (30 deposits): stays VIP, same Office caller', r.vip_category === 'vip' && r.assigned_to === office.id, JSON.stringify(r));
  r = await get('ol_old_prem');
  check('already Premium (60 deposits): stays Premium, same Office caller', r.vip_category === 'premium_vip' && r.assigned_to === office.id, JSON.stringify(r));
  r = await get('ol_old_high');
  check('already High Value (105 deposits): stays, same Office caller', r.vip_category === 'high_value_vip' && r.assigned_to === office.id, JSON.stringify(r));

  r = await get('ol_new99');
  check('99 deposits: stays normal, with their own caller', r.vip_category === 'normal' && r.assigned_to === caller.id, JSON.stringify(r));
  r = await get('ol_new100');
  check('100 deposits: becomes VIP and goes to the Office staff', r.vip_category === 'vip' && r.assigned_to === office.id, JSON.stringify(r));
  r = await get('ol_new149');
  check('149 deposits: VIP (not Premium yet)', r.vip_category === 'vip' && r.assigned_to === office.id, JSON.stringify(r));
  r = await get('ol_new150');
  check('150 deposits: Premium VIP, Office staff', r.vip_category === 'premium_vip' && r.assigned_to === office.id, JSON.stringify(r));
  r = await get('ol_new200');
  check('200 deposits: High Value, Office staff', r.vip_category === 'high_value_vip' && r.assigned_to === office.id, JSON.stringify(r));

  // A second sync changes nothing.
  await C.syncCustomers();
  r = await get('ol_old_vip');
  check('a second sync still leaves the old Office customer alone', r.vip_category === 'vip' && r.assigned_to === office.id);
  r = await get('ol_new99');
  check('  and the 99-deposit customer with the caller', r.vip_category === 'normal' && r.assigned_to === caller.id);

  console.log('--- the one-time change of the stored numbers');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema-v6.5.sql'), 'utf8');
  const setAll = async (a, b, c2) => {
    await db.query("UPDATE settings SET value = to_jsonb($1::int) WHERE key = 'vip_min_count'", [a]);
    await db.query("UPDATE settings SET value = to_jsonb($1::int) WHERE key = 'vip_premium_count'", [b]);
    await db.query("UPDATE settings SET value = to_jsonb($1::int) WHERE key = 'vip_high_count'", [c2]);
  };
  const read = async () => [Number(await db.value("SELECT value FROM settings WHERE key = 'vip_min_count'")),
    Number(await db.value("SELECT value FROM settings WHERE key = 'vip_premium_count'")),
    Number(await db.value("SELECT value FROM settings WHERE key = 'vip_high_count'"))].join('/');
  const had = await db.value("SELECT COUNT(*)::int FROM settings WHERE key = 'vip_min_100_done'");
  check('the migration has run (marker is set)', Number(had) === 1);

  await db.query("DELETE FROM settings WHERE key = 'vip_min_100_done'");
  await setAll(26, 51, 101);
  await db.query(sql);
  check('old defaults 26 / 51 / 101 become 100 / 150 / 200', (await read()) === '100/150/200', await read());

  await setAll(26, 51, 101);
  await db.query(sql);
  check('run again: the marker stops it (a hand-set value is never overwritten)', (await read()) === '26/51/101', await read());

  await db.query("DELETE FROM settings WHERE key = 'vip_min_100_done'");
  await setAll(30, 60, 110);
  await db.query(sql);
  check('numbers somebody set on the Settings screen are left alone', (await read()) === '30/60/110', await read());

  await setAll(100, 150, 200);
  await cleanup();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
