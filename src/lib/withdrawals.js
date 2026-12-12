'use strict';

// Withdrawal uploads (Super Admin only).
//
// The file has UserName, Amount, DATE and UTR. The UTR is the withdrawal's own
// reference, so the same withdrawal can never be counted twice, whatever file
// it comes in. A file is read first (preview) and only saved on "Save".
// Every row counts as successful: the UTR status is always CLEAR. If a file
// does carry a status column, only CLEAR / successful rows are counted.

const crypto = require('crypto');
const db = require('../db');
const sheet = require('./sheet');
const F = require('./finance');

const OK_STATUS = /^(clear|cleared|success|successful|completed|complete|paid|done)$/i;
const MAX_ERRORS = 25;

const utrOf = (v) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').trim();

/** Read a file and keep the rows that are new, waiting for "Save". */
async function stage(buffer, filename, userId) {
  const batch = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 40);
  const parsed = await sheet.parseSheet(buffer, filename, {
    required: ['username', 'qty'],
    positional: ['username', 'qty', 'date', 'txn_id'],
  });

  const errors = parsed.errors.map((e) => ({ line: e.line, reason: e.reason }));
  const fresh = [];
  const seen = new Set();
  let duplicates = 0;
  let notCleared = 0;
  let inFile = 0;

  const known = new Set((await db.rows(
    `SELECT LOWER(utr) AS u FROM withdrawals WHERE utr IS NOT NULL AND utr <> ''`)).map((r) => r.u));

  for (const r of parsed.rows) {
    inFile++;
    const utr = utrOf(r.txn_id);
    if (r.status && !OK_STATUS.test(r.status)) { notCleared++; continue; }
    if (!r.date) { errors.push({ line: r.line, reason: 'date missing or not a date' }); continue; }
    if (!(r.qty > 0)) { errors.push({ line: r.line, reason: 'amount missing' }); continue; }
    if (!utr) { errors.push({ line: r.line, reason: 'UTR missing' }); continue; }
    const key = utr.toLowerCase();
    if (known.has(key) || seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    fresh.push({ username: r.username, amount: r.qty, date: r.date, utr });
  }

  const unknown = fresh.length
    ? Number(await db.value(
      `SELECT COUNT(DISTINCT LOWER(x.u))::int FROM UNNEST($1::text[]) AS x(u)
        WHERE NOT EXISTS (SELECT 1 FROM customers c WHERE LOWER(c.username) = LOWER(x.u))`,
      [fresh.map((r) => r.username)]))
    : 0;

  const dates = fresh.map((r) => r.date).sort();
  const summary = {
    filename, inFile, fresh: fresh.length, duplicates, notCleared, rejected: errors.length,
    amount: fresh.reduce((a, r) => a + r.amount, 0),
    from: dates[0] || null, to: dates[dates.length - 1] || null,
    unknown, errors: errors.slice(0, MAX_ERRORS),
    alreadyUploaded: Number(await db.value('SELECT COUNT(*)::int FROM withdrawals WHERE batch = $1', [batch])) > 0,
  };

  await db.query(
    `INSERT INTO withdrawal_staging (batch, filename, rows, summary, created_by)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)
     ON CONFLICT (batch) DO UPDATE SET rows = EXCLUDED.rows, summary = EXCLUDED.summary,
                                      filename = EXCLUDED.filename, created_by = EXCLUDED.created_by, created_at = NOW()`,
    [batch, String(filename || '').slice(0, 200), JSON.stringify(fresh), JSON.stringify(summary), userId || null]
  );
  return { batch, summary };
}

async function staged(batch) {
  return db.row('SELECT batch, filename, summary, created_at FROM withdrawal_staging WHERE batch = $1', [String(batch || '')]);
}

async function cancel(batch) {
  await db.query('DELETE FROM withdrawal_staging WHERE batch = $1', [String(batch || '')]);
}

/** Save a previewed file. Rows whose UTR is already saved are skipped, never doubled. */
async function confirm(batch, userId) {
  const row = await db.row('SELECT rows FROM withdrawal_staging WHERE batch = $1', [String(batch || '')]);
  if (!row) return null;
  const list = row.rows;
  let inserted = 0;
  await db.tx(async (client) => {
    for (let i = 0; i < list.length; i += 500) {
      const part = list.slice(i, i + 500);
      const out = await client.query(
        `INSERT INTO withdrawals (play_date, username, amount, utr, status, source, batch, created_by)
         SELECT (x->>'date')::date, x->>'username', (x->>'amount')::numeric, x->>'utr',
                'successful', 'upload', $2, $3
           FROM jsonb_array_elements($1::jsonb) AS x
         ON CONFLICT DO NOTHING`,
        [JSON.stringify(part), batch, userId || null]
      );
      inserted += out.rowCount;
    }
    await client.query('DELETE FROM withdrawal_staging WHERE batch = $1', [batch]);
  });
  // The first file sets the go-live date, until someone changes it.
  const set = await db.value("SELECT value #>> '{}' FROM settings WHERE key = 'finance_start'").catch(() => null);
  if (!set && list.length) await F.setStart(list.map((r) => r.date).sort()[0]);
  return { inserted, skipped: list.length - inserted };
}

async function removeBatch(batch) {
  const out = await db.query('DELETE FROM withdrawals WHERE batch = $1', [String(batch || '')]);
  return out.rowCount;
}

async function history() {
  return db.rows(
    `SELECT w.batch, COUNT(*)::int AS rows, SUM(w.amount)::float8 AS amount,
            MIN(w.play_date)::text AS from_date, MAX(w.play_date)::text AS to_date,
            MAX(w.created_at) AS at, MAX(u.name) AS by
       FROM withdrawals w LEFT JOIN users u ON u.id = w.created_by
      WHERE w.batch IS NOT NULL
      GROUP BY w.batch ORDER BY MAX(w.created_at) DESC LIMIT 30`
  );
}

module.exports = { stage, staged, cancel, confirm, removeBatch, history };
