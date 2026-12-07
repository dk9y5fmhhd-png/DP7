'use strict';

// Daily jobs. A customer's status (Active / Inactive / Reactivated) depends on
// the DATE, not only on new deposits: someone who stops depositing turns
// Inactive on day 8 even if nobody uploads anything. So the customer sync runs
// once every day, just after midnight (office time), and catches up when the
// server was down at that time.
//
// Several app copies may run at once: each day is claimed in the `settings`
// table with one atomic statement, so only one copy runs it.

const db = require('../db');
const D = require('./dates');

const KEY = 'daily_sync_last';
const TICK_MS = 5 * 60 * 1000;
const FROM_MINUTE = 5; // not before 00:05 office time

const minuteOfDay = () => {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: D.APP_TZ, hour: '2-digit', minute: '2-digit', hour12: false })
    .format(new Date()).split(':').map(Number);
  return (h % 24) * 60 + m;
};

// true when this copy won today's run; false when it already ran or another copy has it.
async function claim(today) {
  const r = await db.row(
    `INSERT INTO settings (key, value) VALUES ($1, to_jsonb($2::text))
     ON CONFLICT (key) DO UPDATE SET value = to_jsonb($2::text)
       WHERE settings.value #>> '{}' IS DISTINCT FROM $2
     RETURNING key`,
    [KEY, today]
  );
  return !!r;
}

async function release(previous) {
  if (previous) await db.query('UPDATE settings SET value = to_jsonb($2::text) WHERE key = $1', [KEY, previous]);
  else await db.query('DELETE FROM settings WHERE key = $1', [KEY]);
}

// Runs the daily sync if today's has not run. Returns the sync result, or null.
async function runDailySync({ force = false } = {}) {
  const today = D.todayISO();
  if (!force && minuteOfDay() < FROM_MINUTE) return null;
  const previous = await db.value(`SELECT value #>> '{}' FROM settings WHERE key = $1`, [KEY]);
  if (!force && previous === today) return null;
  if (!(await claim(today)) && !force) return null;
  try {
    const r = await require('./customers').syncCustomers();
    console.log(`[daily-sync] ${today}: ${r.total} customers, ${r.updated} updated, ${r.created} new`);
    return r;
  } catch (err) {
    console.error('[daily-sync] failed, will retry:', err.message);
    await release(previous).catch(() => {});
    return null;
  }
}

let timer = null;
function start() {
  if (timer || process.env.DISABLE_SCHEDULER === '1') return;
  const tick = () => runDailySync().catch((e) => console.error('[daily-sync]', e.message));
  timer = setInterval(tick, TICK_MS);
  timer.unref();
  setTimeout(tick, 15 * 1000).unref(); // catch up after a restart
}

module.exports = { start, runDailySync, claim, KEY };
