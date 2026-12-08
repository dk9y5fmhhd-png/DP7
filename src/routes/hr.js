'use strict';

// Two reports live here:
//   /hr        Customer Calling Report — what HR sees (regular customers only,
//              see lib/hr-report.js).
//   /hr/staff  Staff Activity — the office employees' own calls and login
//              times, TODAY ONLY. Not given to HR.
//
// Staff Activity, per office employee, for today:
//   - calls made (and how many connected, total talk time)
//   - call remarks given, by type
//   - login and logout times
//
// Nothing else: no earlier days, no customer usernames, mobiles or deposit
// amounts — HR must not see customer data.

const express = require('express');
const db = require('../db');
const auth = require('../auth');
const D = require('../lib/dates');
const H = require('../lib/hr-report');
const RF = require('../lib/remark-filter');
const { ACTION_TYPES } = require('../lib/actions');

const router = express.Router();


// Office employees: ordinary staff accounts. Super Admins and HR are not
// measured here.
const STAFF = 'is_staff_role(u.role)';

async function todayReport(date) {
  return db.rows(
    `WITH c AS (
       SELECT caller_id,
              COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE status = 'answered' OR duration_sec > 0)::int AS connected,
              COALESCE(SUM(duration_sec), 0)::int AS talk_sec
         FROM calls
        WHERE called_at::date = $1::date AND caller_id IS NOT NULL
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
        WHERE action_date = $1::date AND caller_id IS NOT NULL
        GROUP BY caller_id
     ),
     l AS (
       SELECT user_id,
              COUNT(*) FILTER (WHERE action = 'login')::int AS logins,
              MIN(created_at) FILTER (WHERE action = 'login') AS first_login,
              MAX(created_at) FILTER (WHERE action = 'login') AS last_login,
              MAX(created_at) FILTER (WHERE action = 'logout') AS last_logout
         FROM audit_log
        WHERE action IN ('login', 'logout') AND created_at::date = $1::date AND user_id IS NOT NULL
        GROUP BY user_id
     )
     SELECT u.id, u.name, u.login_id, u.team,
            COALESCE(c.calls, 0) AS calls,
            COALESCE(c.connected, 0) AS connected,
            COALESCE(c.talk_sec, 0) AS talk_sec,
            COALESCE(r.remarks, 0) AS remarks,
            COALESCE(r.interested, 0) AS interested,
            COALESCE(r.will_dep, 0) AS will_dep,
            COALESCE(r.not_int, 0) AS not_int,
            COALESCE(r.no_answer, 0) AS no_answer,
            COALESCE(r.other, 0) AS other,
            COALESCE(l.logins, 0) AS logins,
            to_char(l.first_login, 'HH24:MI') AS login_at,
            to_char(l.last_logout, 'HH24:MI') AS logout_at,
            -- Signed in again after the last sign-out (or never signed out): still on.
            (l.last_login IS NOT NULL AND (l.last_logout IS NULL OR l.last_login > l.last_logout)) AS signed_in
       FROM users u
       LEFT JOIN c ON c.caller_id = u.id
       LEFT JOIN r ON r.caller_id = u.id
       LEFT JOIN l ON l.user_id = u.id
      WHERE ${STAFF}
      ORDER BY COALESCE(c.calls, 0) DESC, u.name`,
    [date]
  );
}

function minutes(sec) {
  const m = Math.round(Number(sec || 0) / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

router.get('/', auth.requireHr, async (req, res, next) => {
  try {
    const r = H.range(req.query);
    const filter = RF.read(req.query);
    const report = await H.summary(r);
    const list = await H.customerList(r, filter, req.query);
    const callers = report.callers.map((c) => ({ id: c.id, name: c.name }));
    await auth.audit(req, 'hr_report_view', `calling ${r.from}..${r.to}`);
    res.render('hr_report', {
      title: 'Calling Report',
      page: 'hr_report',
      range: r, report, list, callers, filter,
      remarkTypes: ACTION_TYPES,
      remarkQs: RF.query(filter),
      statuses: H.STATUSES,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/staff', auth.requirePerm('hr_staff'), async (req, res, next) => {
  try {
    // Always today — a date in the address is ignored.
    const date = D.todayISO();
    const staff = await todayReport(date);

    const totals = staff.reduce((a, s) => ({
      staff: a.staff + 1,
      loggedIn: a.loggedIn + (s.logins ? 1 : 0),
      calls: a.calls + s.calls,
      connected: a.connected + s.connected,
      talk_sec: a.talk_sec + s.talk_sec,
      remarks: a.remarks + s.remarks,
    }), { staff: 0, loggedIn: 0, calls: 0, connected: 0, talk_sec: 0, remarks: 0 });

    await auth.audit(req, 'hr_staff_view', `date=${date}`);
    res.render('hr_staff', {
      title: 'Staff Activity',
      page: 'hr_staff',
      date,
      staff,
      totals,
      minutes,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
