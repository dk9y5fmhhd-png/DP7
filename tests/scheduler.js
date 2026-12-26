'use strict';

/* Daily sync + the 7-day status rule.
   Needs a throw-away database (it writes deposits and customers):
     createdb dp7_sched && DATABASE_URL=postgresql://localhost/dp7_sched npm run migrate
     DATABASE_URL=postgresql://localhost/dp7_sched node tests/scheduler.js */

require('dotenv').config();
const db = require('../src/db');
const D = require('../src/lib/dates');
const C = require('../src/lib/customers');
const S = require('../src/lib/scheduler');

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ' ' + extra}`); };

let n = 0;
async function dep(user, daysAgo, times = 1) {
  for (let i = 0; i < times; i++) {
    await db.query(
      `INSERT INTO deposits (play_date, username, mobile, amount, status, txn_count, txn_id)
       VALUES ($1::date, $2, '9000000000', 500, 'successful', 1, $3)`,
      [D.addDays(D.todayISO(), -daysAgo), user, `t${Date.now()}-${n++}`]
    );
  }
}
const status = (u) => db.value('SELECT status FROM customers WHERE LOWER(username) = LOWER($1)', [u]);

(async () => {
  if (!/dp7_sched|_test/.test(process.env.DATABASE_URL || '')) {
    console.log('Refusing to run: DATABASE_URL must be a throw-away database (dp7_sched).');
    process.exit(2);
  }
  await db.query('DELETE FROM deposits'); await db.query('DELETE FROM customers');
  await db.query("DELETE FROM settings WHERE key = $1", [S.KEY]);

  // Active customer: 3 deposits, last one 6 days ago → Active today.
  await dep('act', 12); await dep('act', 9); await dep('act', 6);
  // Reactivated: was inactive (old deposits), then paid 2 days ago.
  await dep('rea', 40, 2);
  await C.syncCustomers();
  check('long silent customer is Inactive', (await status('rea')) === 'inactive');
  await dep('rea', 2);
  await C.syncCustomers();
  check('Inactive who deposits → Reactivated', (await status('rea')) === 'reactivated');
  check('Active customer stays Active', (await status('act')) === 'active');

  // Time passes: move every deposit 5 days back. rea's last deposit is now 7 days old.
  await db.query("UPDATE deposits SET play_date = play_date - 5");
  await C.syncCustomers();
  check('Reactivated, 7 days without deposit → still Reactivated', (await status('rea')) === 'reactivated', await status('rea'));
  await db.query("UPDATE deposits SET play_date = play_date - 1");
  await C.syncCustomers();
  check('Reactivated, 8 days without deposit → Inactive', (await status('rea')) === 'inactive', await status('rea'));

  // The daily job does that by itself, once a day.
  await db.query("UPDATE deposits SET play_date = play_date + 1"); // rea back to 7 days
  await C.syncCustomers();
  await dep('new1', 0);
  await C.syncCustomers();
  check('single fresh deposit → New', (await status('new1')) === 'new');
  await db.query("UPDATE deposits SET play_date = play_date - 2 WHERE LOWER(username) = 'rea'"); // now 9 days old, not synced
  check('before the daily job: stale status is still shown', (await status('rea')) === 'reactivated');
  const r1 = await S.runDailySync({ force: true });
  check('daily job runs the sync', !!r1);
  check('daily job turned the silent customer Inactive', (await status('rea')) === 'inactive');
  check('the day is recorded', (await db.value(`SELECT value #>> '{}' FROM settings WHERE key = $1`, [S.KEY])) === D.todayISO());
  check('second run the same day does nothing', (await S.runDailySync()) === null);
  check('two copies cannot both claim a day', (await S.claim('2999-01-01')) === true && (await S.claim('2999-01-01')) === false);
  await db.query("DELETE FROM settings WHERE key = $1", [S.KEY]);

  // New client rule: one deposit and no second one within 2 days → Inactive.
  await db.query('DELETE FROM deposits'); await db.query('DELETE FROM customers');
  await dep('nc0', 0); await dep('nc2', 2); await dep('nc3', 3);
  await dep('nr', 3); await dep('nr', 1); // second deposit came in time
  await dep('old', 5); await dep('old', 4); // returning client keeps the 7-day rule
  await C.syncCustomers();
  check('new client, deposit today → New', (await status('nc0')) === 'new');
  check('new client, 2 days, no second deposit → still New', (await status('nc2')) === 'new', await status('nc2'));
  check('new client, 3 days, no second deposit → Inactive', (await status('nc3')) === 'inactive', await status('nc3'));
  check('new client who made a second deposit in time stays Active', (await status('nr')) === 'active', await status('nr'));
  check('a client with more deposits keeps the 7-day rule (5 days → Active)', (await status('old')) === 'active', await status('old'));
  await db.query("INSERT INTO settings (key, value) VALUES ('new_inactive_days', '4') ON CONFLICT (key) DO UPDATE SET value = '4'");
  await C.syncCustomers();
  check('setting it to 4 days → 3 days old is New again', (await status('nc3')) === 'new', await status('nc3'));
  await db.query("DELETE FROM settings WHERE key = 'new_inactive_days'");

  console.log(`\n${pass}/${pass + fail} passed`);
  await db.pool.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
