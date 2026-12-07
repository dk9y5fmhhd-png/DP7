'use strict';

// "Which customers got this remark?" — the search filter on the customer list.
//
//   mode "last": the customer's most recent remark is X
//                (optionally given between two dates)
//   mode "ever": the customer had remark X at least once
//                (optionally between two dates)
//   remark "none": no remark has ever been saved for the customer
//
// Remarks live in `followups` (the customer's own log) and in `remark_events`
// (kept even after a customer is deleted); "ever" looks in both.

const D = require('./dates');
const { ACTION_TYPES: ALL_ACTIONS } = require('./actions');

const NONE = '__none';

// Reads the filter from a query string; anything unknown is ignored.
function read(query) {
  const remark = String(query.remark || '');
  const ok = remark === NONE || ALL_ACTIONS.includes(remark);
  return {
    remark: ok ? remark : '',
    mode: query.rmode === 'ever' ? 'ever' : 'last',
    from: D.isDate(query.rfrom) ? query.rfrom : '',
    to: D.isDate(query.rto) ? query.rto : '',
  };
}

// Pushes its values onto `params` and returns the SQL condition for the row
// alias `alias` (a customer_board / customers row). '' when no filter is set.
function condition(f, params, alias = 'b') {
  if (!f || !f.remark) return '';
  const dates = (col) => {
    let sql = '';
    if (f.from) { params.push(f.from); sql += ` AND ${col} >= $${params.length}::date`; }
    if (f.to) { params.push(f.to); sql += ` AND ${col} <= $${params.length}::date`; }
    return sql;
  };
  if (f.remark === NONE) {
    return `(NOT EXISTS (SELECT 1 FROM followups n WHERE LOWER(n.username) = LOWER(${alias}.username))
         AND NOT EXISTS (SELECT 1 FROM remark_events ne WHERE LOWER(ne.username) = LOWER(${alias}.username)))`;
  }
  params.push(f.remark);
  const type = `$${params.length}`;
  if (f.mode === 'ever') {
    const a = dates('f.action_date');
    const b = dates('e.action_date');
    return `(EXISTS (SELECT 1 FROM followups f WHERE LOWER(f.username) = LOWER(${alias}.username) AND f.action_type = ${type}${a})
         OR EXISTS (SELECT 1 FROM remark_events e WHERE LOWER(e.username) = LOWER(${alias}.username) AND e.action_type = ${type}${b}))`;
  }
  // last: take the newest remark first, then test it.
  return `EXISTS (
      SELECT 1 FROM (
        SELECT f.action_type, f.action_date FROM followups f
         WHERE LOWER(f.username) = LOWER(${alias}.username)
         ORDER BY f.action_date DESC, f.id DESC LIMIT 1) l
       WHERE l.action_type = ${type}${dates('l.action_date')})`;
}

// For the pager links.
const query = (f) => `&remark=${encodeURIComponent(f.remark)}&rmode=${f.mode}&rfrom=${f.from}&rto=${f.to}`;

module.exports = { read, condition, query, NONE };
