'use strict';

// HR's Customer Calling Report.
//
// HR sees how the callers work on REGULAR customers, over a date range:
//   - totals: callers, calls, connected, remarks
//   - each caller: calls and remarks by type
//   - each remark: how many, on how many customers
//   - customers by status (Active / Inactive / Reactivated / New ID)
//   - a customer-wise list (mobile always masked)
//
// Office Users (VIP, Premium VIP, High Value) are never part of it: not in a
// count, not in a list, not through a search. That holds for whoever opens
// the page, and the callers who work Office Users are left out too.
// Staff logins and talk time are not here (see Staff Activity).

const db = require('../db');
const D = require('./dates');
const C = require('./customers');
const RF = require('./remark-filter');

const MAX_DAYS = 366;
const { perOf } = require('./paging');

// A call or remark belongs to a regular customer: not one of the Office Users.
// (A customer that no longer exists is not an Office User either.)
const regular = (col) => `NOT EXISTS (
    SELECT 1 FROM customers ov
     WHERE LOWER(ov.username) = LOWER(${col}) AND ov.vip_category <> 'normal')`;

// Callers HR may see: staff who do not work any Office Users tier.
const CALLERS = `is_staff_role(u.role)
  AND NOT user_has_perm(u.id, 'vip_customers')
  AND NOT user_has_perm(u.id, 'premium_vip')
  AND NOT user_has_perm(u.id, 'high_value')`;

const STATUSES = ['new', 'active', 'inactive', 'reactivated'];

function range(query) {
  const today = D.todayISO();
  let from = D.isDate(query.from) ? query.from : today;
  let to = D.isDate(query.to) ? query.to : today;
  if (from > to) [from, to] = [to, from];
  const earliest = D.addDays(to, -(MAX_DAYS - 1));
  if (from < earliest) from = earliest;
  return { from, to };
}

async function summary({ from, to }) {
  const callers = await db.rows(
    `WITH c AS (
       SELECT caller_id,
              COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE status = 'answered' OR duration_sec > 0)::int AS connected
         FROM calls
        WHERE called_at::date BETWEEN $1::date AND $2::date AND caller_id IS NOT NULL
          AND ${regular('calls.username')}
        GROUP BY caller_id
     ),
     r AS (
       SELECT caller_id,
              COUNT(*)::int AS remarks,
              COUNT(*) FILTER (WHERE action_type = 'Interested')::int AS interested,
              COUNT(*) FILTER (WHERE action_type = 'Will Deposit')::int AS will_dep,
              COUNT(*) FILTER (WHERE action_type = 'Not Interested')::int AS not_int,
              COUNT(*) FILTER (WHERE action_type IN ('No Answer', 'Number Not Reachable'))::int AS no_answer,
              COUNT(*) FILTER (WHERE action_type NOT IN ('Interested', 'Will Deposit', 'Not Interested',
                                                         'No Answer', 'Number Not Reachable'))::int AS other
         FROM remark_events
        WHERE action_date BETWEEN $1::date AND $2::date AND caller_id IS NOT NULL
          AND ${regular('remark_events.username')}
        GROUP BY caller_id
     )
     SELECT u.id, u.name, u.login_id, u.team,
            COALESCE(c.calls, 0) AS calls, COALESCE(c.connected, 0) AS connected,
            COALESCE(r.remarks, 0) AS remarks, COALESCE(r.interested, 0) AS interested,
            COALESCE(r.will_dep, 0) AS will_dep, COALESCE(r.not_int, 0) AS not_int,
            COALESCE(r.no_answer, 0) AS no_answer, COALESCE(r.other, 0) AS other
       FROM users u
       LEFT JOIN c ON c.caller_id = u.id
       LEFT JOIN r ON r.caller_id = u.id
      WHERE ${CALLERS}
      ORDER BY COALESCE(c.calls, 0) DESC, u.name`,
    [from, to]
  );

  const byRemark = await db.rows(
    `SELECT action_type, COUNT(*)::int AS remarks, COUNT(DISTINCT LOWER(username))::int AS customers
       FROM remark_events
      WHERE action_date BETWEEN $1::date AND $2::date
        AND ${regular('remark_events.username')}
      GROUP BY action_type ORDER BY remarks DESC, action_type`,
    [from, to]
  );

  const status = await db.row(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status = 'new')::int AS new,
            COUNT(*) FILTER (WHERE status = 'active')::int AS active,
            COUNT(*) FILTER (WHERE status = 'inactive')::int AS inactive,
            COUNT(*) FILTER (WHERE status = 'reactivated')::int AS reactivated
       FROM customers WHERE vip_category = 'normal' AND status <> 'no_deposit' AND blacklisted_at IS NULL`
  );

  const totals = callers.reduce((a, c) => ({
    callers: a.callers + 1, calls: a.calls + c.calls, connected: a.connected + c.connected,
    remarks: a.remarks + c.remarks,
  }), { callers: 0, calls: 0, connected: 0, remarks: 0 });

  return { callers, byRemark, status, totals };
}

// The customer-wise list. Mobile numbers are masked here and nowhere else.
async function customerList({ from, to }, filter, query) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const status = STATUSES.includes(query.status) ? query.status : '';
  const q = String(query.q || '').trim().toLowerCase();
  const caller = /^\d{1,9}$/.test(String(query.caller || '')) ? Number(query.caller) : 0;

  const params = [];
  const conds = [`b.vip_category = 'normal'`, `b.status <> 'no_deposit'`];
  if (status) { params.push(status); conds.push(`b.status = $${params.length}`); }
  if (caller) { params.push(caller); conds.push(`b.assigned_to = $${params.length}`); }
  // Username only: searching by mobile would let HR find out numbers.
  if (q) { params.push(`%${q}%`); conds.push(`LOWER(b.username) LIKE $${params.length}`); }
  const remarkSql = RF.condition(filter, params, 'b');
  if (remarkSql) conds.push(remarkSql);
  const where = conds.join(' AND ');

  const count = Number(await db.value(`SELECT COUNT(*)::int FROM customer_board b WHERE ${where}`, params));
  const pages = Math.max(1, Math.ceil(count / perOf({ query })));
  const safe = Math.min(page, pages);

  params.push(from, to);
  const f = params.length - 1;
  const rows = await db.rows(
    `SELECT b.username, b.mobile, b.status, b.deposit_count, b.last_deposit::text AS last_deposit,
            u.name AS caller_name,
            (SELECT COUNT(*)::int FROM calls k
              WHERE LOWER(k.username) = LOWER(b.username)
                AND k.called_at::date BETWEEN $${f}::date AND $${f + 1}::date) AS calls,
            (SELECT x.action_type FROM followups x WHERE LOWER(x.username) = LOWER(b.username)
              ORDER BY x.action_date DESC, x.id DESC LIMIT 1) AS last_remark,
            (SELECT x.action_date::text FROM followups x WHERE LOWER(x.username) = LOWER(b.username)
              ORDER BY x.action_date DESC, x.id DESC LIMIT 1) AS last_remark_on
       FROM customer_board b
       LEFT JOIN users u ON u.id = b.assigned_to
      WHERE ${where}
      ORDER BY b.username
      LIMIT ${perOf({ query })} OFFSET ${(safe - 1) * perOf({ query })}`,
    params
  );
  return {
    rows: rows.map(({ mobile, ...r }) => ({ ...r, mobile_shown: C.maskMobile(mobile) })),
    count, page: safe, pages, status, q, caller,
  };
}

module.exports = { range, summary, customerList, regular, CALLERS, STATUSES };
