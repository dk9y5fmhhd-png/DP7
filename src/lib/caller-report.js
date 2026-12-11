'use strict';

// Performance Report — each caller's own work report.
//
//   Customers: assigned to the caller, by status (Active / Reactivated /
//              Inactive / New) as they are right now, and the Active share
//              ((Active + Reactivated) out of all assigned customers).
//   Work:      calls, connected calls, customers handled and remarks given
//              by the caller in a date range.
//
// A caller sees only their own row. The Super Admin sees every caller.
// Mobile numbers and customer names are not part of it.

const db = require('../db');
const D = require('./dates');

const MAX_DAYS = 366;

// Last 7 days (today included) unless a range is asked for.
function range(query) {
  const today = D.todayISO();
  let to = D.isDate(query.to) ? query.to : today;
  let from = D.isDate(query.from) ? query.from : D.addDays(to, -6);
  if (from > to) [from, to] = [to, from];
  const earliest = D.addDays(to, -(MAX_DAYS - 1));
  if (from < earliest) from = earliest;
  return { from, to };
}

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/** One row per caller. `onlyUser` limits it to that account (a caller's own page). */
async function callers({ from, to }, onlyUser = null) {
  const rows = await db.rows(
    `WITH a AS (
       SELECT assigned_to AS uid,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE status = 'reactivated')::int AS reactivated,
              COUNT(*) FILTER (WHERE status = 'inactive')::int AS inactive,
              COUNT(*) FILTER (WHERE status = 'new')::int AS new,
              COUNT(*) FILTER (WHERE status = 'no_deposit')::int AS no_deposit
         FROM customers
        WHERE assigned_to IS NOT NULL AND blacklisted_at IS NULL
        GROUP BY assigned_to
     ),
     k AS (
       SELECT caller_id AS uid, COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE status = 'answered' OR duration_sec > 0)::int AS connected
         FROM calls
        WHERE called_at::date BETWEEN $1::date AND $2::date AND caller_id IS NOT NULL
        GROUP BY caller_id
     ),
     r AS (
       SELECT caller_id AS uid, COUNT(*)::int AS remarks,
              COUNT(*) FILTER (WHERE action_type = 'Interested')::int AS interested,
              COUNT(*) FILTER (WHERE action_type = 'Will Deposit')::int AS will_dep,
              COUNT(*) FILTER (WHERE action_type = 'Not Interested')::int AS not_int,
              COUNT(*) FILTER (WHERE action_type IN ('No Answer', 'Number Not Reachable'))::int AS no_answer
         FROM remark_events
        WHERE action_date BETWEEN $1::date AND $2::date AND caller_id IS NOT NULL
        GROUP BY caller_id
     ),
     h AS (
       SELECT uid, COUNT(DISTINCT uname)::int AS handled FROM (
         SELECT caller_id AS uid, LOWER(username) AS uname FROM calls
          WHERE called_at::date BETWEEN $1::date AND $2::date AND caller_id IS NOT NULL
         UNION ALL
         SELECT caller_id, LOWER(username) FROM remark_events
          WHERE action_date BETWEEN $1::date AND $2::date AND caller_id IS NOT NULL
       ) x GROUP BY uid
     )
     SELECT u.id, u.name, u.login_id, u.team,
            COALESCE(a.total, 0) AS total, COALESCE(a.active, 0) AS active,
            COALESCE(a.reactivated, 0) AS reactivated, COALESCE(a.inactive, 0) AS inactive,
            COALESCE(a.new, 0) AS new, COALESCE(a.no_deposit, 0) AS no_deposit,
            COALESCE(k.calls, 0) AS calls, COALESCE(k.connected, 0) AS connected,
            COALESCE(h.handled, 0) AS handled, COALESCE(r.remarks, 0) AS remarks,
            COALESCE(r.interested, 0) AS interested, COALESCE(r.will_dep, 0) AS will_dep,
            COALESCE(r.not_int, 0) AS not_int, COALESCE(r.no_answer, 0) AS no_answer
       FROM users u
       LEFT JOIN a ON a.uid = u.id
       LEFT JOIN k ON k.uid = u.id
       LEFT JOIN r ON r.uid = u.id
       LEFT JOIN h ON h.uid = u.id
      WHERE is_staff_role(u.role) AND ($3::int IS NULL OR u.id = $3::int)
      ORDER BY COALESCE(a.total, 0) DESC, u.name`,
    [from, to, onlyUser]
  );
  return rows.map((c) => ({
    ...c,
    active_pct: pct(c.active + c.reactivated, c.total),
    connect_pct: pct(c.connected, c.calls),
  }));
}

function totals(list) {
  const t = list.reduce((a, c) => {
    for (const k of ['total', 'active', 'reactivated', 'inactive', 'new', 'no_deposit', 'calls', 'connected',
      'handled', 'remarks', 'interested', 'will_dep', 'not_int', 'no_answer']) a[k] += c[k];
    return a;
  }, Object.fromEntries(['total', 'active', 'reactivated', 'inactive', 'new', 'no_deposit', 'calls', 'connected',
    'handled', 'remarks', 'interested', 'will_dep', 'not_int', 'no_answer'].map((k) => [k, 0])));
  t.active_pct = pct(t.active + t.reactivated, t.total);
  t.connect_pct = pct(t.connected, t.calls);
  return t;
}

module.exports = { range, callers, totals, pct };
