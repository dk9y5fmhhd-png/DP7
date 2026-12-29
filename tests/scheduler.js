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

  // My Calls: a new client who just went Inactive is due that same day, not 5 days after the deposit.
  const due = (u) => db.value('SELECT next_touch_on::text FROM customers WHERE LOWER(username) = $1', [u]);
  await db.query("DELETE FROM settings WHERE key = 'new_inactive_days'");
  await dep('fi3', 3); await dep('fi4', 4); await dep('multi', 4); await dep('multi', 3);
  await dep('dorm', 50);
  await C.syncCustomers();
  console.log(await db.rows("select username,status,cadence_tier,last_deposit::text,next_touch_on::text from customers where username like 'fi%'"));
  check('new client, Inactive at day 3 → call due today', (await due('fi3')) === D.todayISO(), await due('fi3'));
  check('new client, Inactive since day 4 → already due', (await due('fi4')) <= D.todayISO(), await due('fi4'));
  // A remark made while they were still New (follow-up in the future) must not hold them back.
  const fu = (u, actionAgo, nextIn) => db.query(
    "INSERT INTO followups (username, action_type, action_date, follow_up_on, created_by) VALUES ($1,'Interested',$2::date,$3::date,(SELECT id FROM users ORDER BY id LIMIT 1))",
    [u, D.addDays(D.todayISO(), -actionAgo), D.addDays(D.todayISO(), nextIn)]);
  await dep('rm1', 4); await fu('rm1', 3, 3);   // remarked on day 1, follow-up in 3 days
  await dep('rm2', 4); await fu('rm2', 0, 3);   // remarked today (after turning Inactive), follow-up in 3 days
  await C.syncCustomers();
  check('remark set while New, follow-up later → still due today once Inactive', (await due('rm1')) <= D.todayISO(), await due('rm1'));
  check('remark made after turning Inactive → the caller\'s follow-up date is kept', (await due('rm2')) === D.addDays(D.todayISO(), 3), await due('rm2'));
  await require('../src/lib/cadence').refreshOne('rm1');
  check('same result when one client is refreshed (after a remark is saved)', (await due('rm1')) <= D.todayISO(), await due('rm1'));
  check('an old single-deposit client (50 days) keeps its normal gap (deposit + 12)', (await due('dorm')) === D.addDays(D.todayISO(), -50 + 12), await due('dorm'));
  check('client with more deposits keeps the normal gap (12 days after the last deposit)', (await due('multi')) === D.addDays(D.todayISO(), -3 + 12), await due('multi'));

  // A client who deposits AFTER the last call/remark: the deposit counts as a touch, so the old follow-up date no longer makes them due.
  await dep('dp1', 10); await dep('dp1', 0); await fu('dp1', 3, 0);   // called 3 days ago, follow-up today, deposited today
  await dep('dp2', 10); await dep('dp2', 0); await fu('dp2', 5, 0);   // same, but VIP
  await dep('dp3', 10); await dep('dp3', 0); await fu('dp3', 0, 3);   // remark made today, after the deposit: the caller's date stays
  await C.syncCustomers();
  await db.query("UPDATE customers SET vip_category = 'premium_vip' WHERE LOWER(username) = 'dp2'");
  await require('../src/lib/cadence').refreshAll();
  check('Active client deposited after the last remark → next call = deposit + 12', (await due('dp1')) === D.addDays(D.todayISO(), 12), await due('dp1'));
  check('VIP who deposited after the last remark → next call = deposit + 5, not due today', (await due('dp2')) === D.addDays(D.todayISO(), 5), await due('dp2'));
  check('remark made after the deposit → the caller\'s follow-up date is kept', (await due('dp3')) === D.addDays(D.todayISO(), 3), await due('dp3'));
  await db.query("UPDATE customers SET next_touch_on = CURRENT_DATE WHERE LOWER(username) = 'dp1'");
  await require('../src/lib/cadence').refreshOne('dp1');
  check('refreshOne gives the same result for the deposit-after-remark client', (await due('dp1')) === D.addDays(D.todayISO(), 12), await due('dp1'));

  console.log(`\n${pass}/${pass + fail} passed`);
  await db.pool.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
