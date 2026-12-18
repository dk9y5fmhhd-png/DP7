'use strict';

// Deposits, withdrawals and the Net Deposit Balance.
//
//   Net Deposit Balance = successful deposits - successful withdrawals.
//   It is NOT business profit: bonuses, fees and reversals are not in it.
//
// Both sides are counted from the go-live date (settings.finance_start), so
// the net compares like with like. Customers' lifetime deposit total on the
// Customers page is unchanged.
//
// Who sees what (one rule, applied to every query here):
//   Super Admin        every customer, Office Users included
//   HR                 regular customers of every caller, NEVER an Office User
//   Everyone else      only the customers assigned to them (an Office person:
//                      the VIP customers assigned to them) — never anyone else's
// Blacklisted customers are not part of customer_board, so they are left out.

const db = require('../db');
const auth = require('../auth');
const D = require('./dates');
const V = require('./vip-access');

/* ------------------------------ go-live date ------------------------------ */

async function start() {
  const set = await db.value("SELECT value #>> '{}' FROM settings WHERE key = 'finance_start'").catch(() => null);
  if (set && D.isDate(set)) return set;
  const first = await db.value('SELECT MIN(play_date)::text FROM withdrawals').catch(() => null);
  return first || null;
}

async function setStart(iso) {
  if (!D.isDate(iso)) throw new Error('Enter a date.');
  await db.query(
    `INSERT INTO settings (key, value) VALUES ('finance_start', to_jsonb($1::text))
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [iso]);
}

/* ------------------------------ who sees what ------------------------------ */

/**
 * The customers a person may see money for, as SQL on customer_board `b`.
 * `group` (regular | office) narrows it, for the Super Admin only.
 */
async function scope(user, group = '') {
  const v = await V.viewer(user);
  if (auth.isSuper(user) || v.admin) {
    const g = group === 'regular' ? "b.vip_category = 'normal'" : group === 'office' ? "b.vip_category <> 'normal'" : 'TRUE';
    return { kind: 'all', cond: g, me: user.id };
  }
  if (auth.can(user, 'hr_report')) return { kind: 'hr', cond: "b.vip_category = 'normal'", me: user.id };
  const id = Number(user.id) || 0;
  return { kind: 'own', cond: `b.assigned_to = ${id} AND ${V.ownedVisibleSql('b', String(id))}`, me: id };
}

/* ------------------------------ the figures ------------------------------ */

function month(ym) {
  const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(ym || '')) ? ym : D.todayISO().slice(0, 7);
  const first = `${m}-01`;
  const [y, mo] = m.split('-').map(Number);
  const next = mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, '0')}-01`;
  const prevY = mo === 1 ? y - 1 : y;
  const prevM = mo === 1 ? 12 : mo - 1;
  return { ym: m, from: first, to: next, prev: `${prevY}-${String(prevM).padStart(2, '0')}` };
}

// Per customer: deposits, withdrawals and net — since go-live and in the month.
// Parameters: $1 go-live (or null), $2 month start, $3 month end (exclusive).
function figuresCte(cond) {
  const inMonth = 'x.play_date >= $2::date AND x.play_date < $3::date';
  return `WITH sc AS (
      SELECT b.id, b.username, LOWER(b.username) AS u, b.assigned_to, b.vip_category, b.status, b.deposit_count
        FROM customer_board b WHERE ${cond}
    ),
    d AS (
      SELECT s.u, SUM(x.amount) AS amt, SUM(x.txn_count) AS cnt,
             SUM(x.amount) FILTER (WHERE ${inMonth}) AS m_amt,
             SUM(x.txn_count) FILTER (WHERE ${inMonth}) AS m_cnt
        FROM sc s JOIN deposits x ON LOWER(x.username) = s.u AND x.status = 'successful'
                                 AND ($1::date IS NULL OR x.play_date >= $1::date)
       GROUP BY s.u
    ),
    w AS (
      SELECT s.u, SUM(x.amount) AS amt, COUNT(*) AS cnt,
             SUM(x.amount) FILTER (WHERE ${inMonth}) AS m_amt,
             COUNT(*) FILTER (WHERE ${inMonth}) AS m_cnt
        FROM sc s JOIN withdrawals x ON LOWER(x.username) = s.u AND x.status = 'successful'
                                    AND ($1::date IS NULL OR x.play_date >= $1::date)
       GROUP BY s.u
    ),
    f AS (
      SELECT sc.id, sc.username, sc.assigned_to, sc.vip_category, sc.status,
             COALESCE(d.amt, 0)::float8 AS dep_amt, COALESCE(d.cnt, 0)::int AS dep_cnt,
             COALESCE(w.amt, 0)::float8 AS wd_amt, COALESCE(w.cnt, 0)::int AS wd_cnt,
             (COALESCE(d.amt, 0) - COALESCE(w.amt, 0))::float8 AS net,
             COALESCE(d.m_amt, 0)::float8 AS m_dep, COALESCE(d.m_cnt, 0)::int AS m_dep_cnt,
             COALESCE(w.m_amt, 0)::float8 AS m_wd, COALESCE(w.m_cnt, 0)::int AS m_wd_cnt,
             (COALESCE(d.m_amt, 0) - COALESCE(w.m_amt, 0))::float8 AS m_net
        FROM sc LEFT JOIN d ON d.u = sc.u LEFT JOIN w ON w.u = sc.u
    )`;
}

const SUMS = `COUNT(*)::int AS customers,
       COALESCE(SUM(dep_amt), 0)::float8 AS dep_amt, COALESCE(SUM(dep_cnt), 0)::int AS dep_cnt,
       COALESCE(SUM(wd_amt), 0)::float8 AS wd_amt, COALESCE(SUM(wd_cnt), 0)::int AS wd_cnt,
       COALESCE(SUM(net), 0)::float8 AS net,
       COALESCE(SUM(m_dep), 0)::float8 AS m_dep, COALESCE(SUM(m_wd), 0)::float8 AS m_wd,
       COALESCE(SUM(m_net), 0)::float8 AS m_net`;

const args = (startISO, m) => [startISO || null, m.from, m.to];

async function totals(sc, startISO, m) {
  return db.row(`${figuresCte(sc.cond)} SELECT ${SUMS} FROM f`, args(startISO, m));
}

async function byCaller(sc, startISO, m) {
  return db.rows(
    `${figuresCte(sc.cond)}
     SELECT f.assigned_to AS id, COALESCE(u.name, '—') AS name, u.login_id, ${SUMS.replace(/COUNT\(\*\)::int AS customers/, 'COUNT(*)::int AS customers')}
       FROM f LEFT JOIN users u ON u.id = f.assigned_to
      GROUP BY f.assigned_to, u.name, u.login_id
      ORDER BY customers DESC, name`,
    args(startISO, m)
  );
}

const SORTS = {
  net_desc: 'net DESC, username', net_asc: 'net ASC, username',
  dep_desc: 'dep_amt DESC, username', wd_desc: 'wd_amt DESC, username',
  m_net_desc: 'm_net DESC, username', m_net_asc: 'm_net ASC, username',
  m_dep_desc: 'm_dep DESC, username', m_wd_desc: 'm_wd DESC, username',
  name: 'username',
};
const { perOf } = require('./paging');

async function customers(sc, startISO, m, query) {
  const p = args(startISO, m);
  const conds = ['TRUE'];
  const q = String(query.q || '').trim().toLowerCase();
  if (q) { p.push(`%${q}%`); conds.push(`LOWER(f.username) LIKE $${p.length}`); }
  if (['active', 'new', 'reactivated', 'inactive', 'no_deposit'].includes(query.status)) {
    p.push(query.status); conds.push(`f.status = $${p.length}`);
  }
  const caller = String(query.caller || '');
  if (caller === 'none') conds.push('f.assigned_to IS NULL');
  else if (/^\d{1,9}$/.test(caller)) { p.push(Number(caller)); conds.push(`f.assigned_to = $${p.length}`); }
  if (query.active === '1') conds.push('(f.m_dep > 0 OR f.m_wd > 0)'); // moved money in the month
  const where = conds.join(' AND ');
  const order = SORTS[query.sort] || SORTS.net_desc;
  const page = Math.max(1, parseInt(query.page, 10) || 1);

  const count = Number(await db.value(`${figuresCte(sc.cond)} SELECT COUNT(*)::int FROM f WHERE ${where}`, p));
  const pages = Math.max(1, Math.ceil(count / perOf({ query })));
  const safe = Math.min(page, pages);
  const rows = await db.rows(
    `${figuresCte(sc.cond)}
     SELECT f.*, u.name AS caller_name FROM f LEFT JOIN users u ON u.id = f.assigned_to
      WHERE ${where} ORDER BY ${order} LIMIT ${perOf({ query })} OFFSET ${(safe - 1) * perOf({ query })}`,
    p
  );
  return { rows, count, page: safe, pages, q, sort: SORTS[query.sort] ? query.sort : 'net_desc', caller, status: query.status || '' };
}

// Month by month since go-live (newest first).
async function months(sc, startISO) {
  return db.rows(
    `WITH sc AS (SELECT LOWER(b.username) AS u FROM customer_board b WHERE ${sc.cond}),
          m AS (
            SELECT date_trunc('month', x.play_date)::date AS mo, SUM(x.amount) AS dep, SUM(x.txn_count) AS dep_cnt,
                   0::numeric AS wd, 0::bigint AS wd_cnt
              FROM deposits x JOIN sc ON LOWER(x.username) = sc.u
             WHERE x.status = 'successful' AND ($1::date IS NULL OR x.play_date >= $1::date)
             GROUP BY 1
            UNION ALL
            SELECT date_trunc('month', x.play_date)::date, 0, 0, SUM(x.amount), COUNT(*)
              FROM withdrawals x JOIN sc ON LOWER(x.username) = sc.u
             WHERE x.status = 'successful' AND ($1::date IS NULL OR x.play_date >= $1::date)
             GROUP BY 1)
     SELECT to_char(mo, 'YYYY-MM') AS ym,
            COALESCE(SUM(dep), 0)::float8 AS dep, COALESCE(SUM(dep_cnt), 0)::int AS dep_cnt,
            COALESCE(SUM(wd), 0)::float8 AS wd, COALESCE(SUM(wd_cnt), 0)::int AS wd_cnt,
            (COALESCE(SUM(dep), 0) - COALESCE(SUM(wd), 0))::float8 AS net
       FROM m GROUP BY mo ORDER BY mo DESC`,
    [startISO || null]
  );
}

// Calling lists: the figures of a page of customers (lower-cased username -> figures).
async function figuresFor(usernames, startISO, m) {
  const names = [...new Set((usernames || []).map((u) => String(u).toLowerCase()))];
  const out = new Map(names.map((u) => [u, { dep: 0, wd: 0, net: 0, m_dep: 0, m_wd: 0, m_net: 0 }]));
  if (!names.length) return out;
  const inMonth = 'play_date >= $3::date AND play_date < $4::date';
  const p = [names, startISO || null, m.from, m.to];
  const dep = await db.rows(
    `SELECT LOWER(username) AS u, SUM(amount)::float8 AS a,
            SUM(amount) FILTER (WHERE ${inMonth})::float8 AS ma
       FROM deposits WHERE status = 'successful' AND LOWER(username) = ANY($1::text[])
        AND ($2::date IS NULL OR play_date >= $2::date) GROUP BY 1`, p);
  const wd = await db.rows(
    `SELECT LOWER(username) AS u, SUM(amount)::float8 AS a,
            SUM(amount) FILTER (WHERE ${inMonth})::float8 AS ma
       FROM withdrawals WHERE status = 'successful' AND LOWER(username) = ANY($1::text[])
        AND ($2::date IS NULL OR play_date >= $2::date) GROUP BY 1`, p);
  for (const r of dep) { const o = out.get(r.u); o.dep = r.a || 0; o.m_dep = r.ma || 0; }
  for (const r of wd) { const o = out.get(r.u); o.wd = r.a || 0; o.m_wd = r.ma || 0; }
  for (const o of out.values()) { o.net = o.dep - o.wd; o.m_net = o.m_dep - o.m_wd; }
  return out;
}

// Sorts that use only this month's money (the only money callers, Office staff and HR may see).
const MONTH_SORTS = ['m_net_desc', 'm_net_asc', 'm_dep_desc', 'm_wd_desc', 'name'];


// One customer, all time (no go-live cut-off): everything deposited and withdrawn since their first
// recorded deposit. Super Admin only — the route checks that.
async function general(username) {
  const u = String(username || '').trim().toLowerCase();
  if (!u) return null;
  const cust = await db.row(
    `SELECT c.username, c.status, c.vip_category, c.mobile, u.name AS caller_name
       FROM customers c LEFT JOIN users u ON u.id = c.assigned_to WHERE LOWER(c.username) = $1`, [u]);
  const dep = await db.row(
    `SELECT COALESCE(SUM(amount), 0)::float8 AS amt, COALESCE(SUM(txn_count), 0)::int AS cnt,
            MIN(play_date)::text AS first, MAX(play_date)::text AS last, MIN(username) AS name
       FROM deposits WHERE LOWER(username) = $1 AND status = 'successful'`, [u]);
  const wd = await db.row(
    `SELECT COALESCE(SUM(amount), 0)::float8 AS amt, COUNT(*)::int AS cnt, MIN(username) AS name
       FROM withdrawals WHERE LOWER(username) = $1 AND status = 'successful'`, [u]);
  if (!cust && !dep.cnt && !wd.cnt) return null;
  const months = await db.rows(
    `WITH m AS (
       SELECT date_trunc('month', play_date)::date AS mo, SUM(amount) AS dep, SUM(txn_count) AS dep_cnt, 0::numeric AS wd, 0::bigint AS wd_cnt
         FROM deposits WHERE LOWER(username) = $1 AND status = 'successful' GROUP BY 1
       UNION ALL
       SELECT date_trunc('month', play_date)::date, 0, 0, SUM(amount), COUNT(*)
         FROM withdrawals WHERE LOWER(username) = $1 AND status = 'successful' GROUP BY 1)
     SELECT to_char(mo, 'YYYY-MM') AS ym,
            COALESCE(SUM(dep), 0)::float8 AS dep, COALESCE(SUM(dep_cnt), 0)::int AS dep_cnt,
            COALESCE(SUM(wd), 0)::float8 AS wd, COALESCE(SUM(wd_cnt), 0)::int AS wd_cnt,
            (COALESCE(SUM(dep), 0) - COALESCE(SUM(wd), 0))::float8 AS net
       FROM m GROUP BY mo ORDER BY mo DESC`, [u]);
  // Withdrawal files only started at some date; money out before that is not in the system.
  const wdFrom = await db.value("SELECT MIN(play_date)::text FROM withdrawals WHERE status = 'successful'");
  return {
    username: (cust && cust.username) || dep.name || wd.name, customer: cust || null,
    dep, wd, net: dep.amt - wd.amt, months, wdFrom,
    wdGap: Boolean(dep.first && wdFrom && dep.first < wdFrom),
  };
}

module.exports = { general, start, setStart, scope, month, totals, byCaller, customers, months, figuresFor, SORTS, MONTH_SORTS };
