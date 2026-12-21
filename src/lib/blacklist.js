'use strict';

// Blacklist and Wrong Number.
//
// "Fake" no longer deletes a customer: the customer is blacklisted. Their
// record, deposits and history stay; they leave every calling list, split and
// report (customer_board does not contain them) and nobody is assigned them.
// Only the Blacklist page (and its Excel) shows them — with the full mobile.
//
// Customers who were deleted as Fake before this existed have only their
// remark left (remark_events); they are listed too, with what is known.
//
// Wrong Number: the latest remark is "Wrong Number" and the admin has not
// corrected the mobile since. Correcting it clears the mark.

const ExcelJS = require('exceljs');
const db = require('../db');
const D = require('./dates');

const MAX_DAYS = 366;
const { perOf } = require('./paging');

// The calendar day (office time) a blacklisting happened.
const DAY = `(c.blacklisted_at AT TIME ZONE '${D.APP_TZ}')::date`;

/* ------------------------------ marking ------------------------------ */

/**
 * Blacklist a customer (by username). The caller who had them is remembered,
 * and the customer is taken off that caller. Returns how many rows changed.
 */
async function mark(client, { username, userId, note }) {
  const out = await client.query(
    `UPDATE customers
        SET blacklisted_at = NOW(), blacklisted_by = $2, blacklist_note = $3,
            blacklist_prev_caller = assigned_to, assigned_to = NULL
      WHERE LOWER(username) = LOWER($1) AND blacklisted_at IS NULL`,
    [username, userId || null, String(note || '').slice(0, 2000)]
  );
  return out.rowCount;
}

async function restore(id) {
  const out = await db.query(
    `UPDATE customers
        SET blacklisted_at = NULL, blacklisted_by = NULL, blacklist_note = '',
            assigned_to = COALESCE(assigned_to, blacklist_prev_caller), blacklist_prev_caller = NULL
      WHERE id = $1 AND blacklisted_at IS NOT NULL
      RETURNING username`,
    [Number(id) || 0]
  );
  return out.rows[0] ? out.rows[0].username : null;
}

/* ------------------------------ the list ------------------------------ */

function range(query) {
  const today = D.todayISO();
  const hasFrom = D.isDate(query.from);
  const hasTo = D.isDate(query.to);
  if (!hasFrom && !hasTo) return { from: '', to: '' }; // all time
  let to = hasTo ? query.to : today;
  let from = hasFrom ? query.from : D.addDays(to, -(MAX_DAYS - 1));
  if (from > to) [from, to] = [to, from];
  return { from, to };
}

function where(r, query) {
  const params = [];
  const conds = ['c.blacklisted_at IS NOT NULL'];
  if (r.from) { params.push(r.from); conds.push(`${DAY} >= $${params.length}::date`); }
  if (r.to) { params.push(r.to); conds.push(`${DAY} <= $${params.length}::date`); }
  const by = /^\d{1,9}$/.test(String(query.by || '')) ? Number(query.by) : 0;
  if (by) { params.push(by); conds.push(`c.blacklisted_by = $${params.length}`); }
  const q = String(query.q || '').trim().toLowerCase();
  if (q) { params.push(`%${q}%`); conds.push(`(LOWER(c.username) LIKE $${params.length} OR c.mobile LIKE $${params.length})`); }
  if (query.again === '1') conds.push(`c.last_deposit IS NOT NULL AND c.last_deposit > ${DAY}`);
  return { sql: conds.join(' AND '), params, by, q };
}

const COLS = `c.id, c.username, c.mobile, c.status, c.vip_category, c.deposit_count, c.deposit_amount,
       c.last_deposit::text AS last_deposit, c.blacklist_note AS note,
       to_char(c.blacklisted_at AT TIME ZONE '${D.APP_TZ}', 'YYYY-MM-DD HH24:MI') AS blacklisted_on,
       (c.last_deposit IS NOT NULL AND c.last_deposit > ${DAY}) AS deposited_after,
       mu.name AS marked_by, pc.name AS prev_caller`;
const FROM = `FROM customers c
       LEFT JOIN users mu ON mu.id = c.blacklisted_by
       LEFT JOIN users pc ON pc.id = c.blacklist_prev_caller`;

async function stats() {
  return db.row(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE ${DAY} = (NOW() AT TIME ZONE '${D.APP_TZ}')::date)::int AS today,
            COUNT(*) FILTER (WHERE ${DAY} >= (NOW() AT TIME ZONE '${D.APP_TZ}')::date - 6)::int AS week,
            COUNT(*) FILTER (WHERE c.last_deposit IS NOT NULL AND c.last_deposit > ${DAY})::int AS again,
            (SELECT COUNT(*)::int FROM remark_events r
              WHERE r.action_type = 'Fake'
                AND NOT EXISTS (SELECT 1 FROM customers x WHERE LOWER(x.username) = LOWER(r.username))) AS deleted_earlier
       FROM customers c WHERE c.blacklisted_at IS NOT NULL`
  );
}

async function list(query, { all = false } = {}) {
  const r = range(query);
  const w = where(r, query);
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const count = Number(await db.value(`SELECT COUNT(*)::int FROM customers c WHERE ${w.sql}`, w.params));
  const pages = all ? 1 : Math.max(1, Math.ceil(count / perOf({ query })));
  const safe = Math.min(page, pages);
  const rows = await db.rows(
    `SELECT ${COLS} ${FROM} WHERE ${w.sql}
      ORDER BY c.blacklisted_at DESC, c.username
      ${all ? '' : `LIMIT ${perOf({ query })} OFFSET ${(safe - 1) * perOf({ query })}`}`,
    w.params
  );
  return { rows, count, page: safe, pages, range: r, by: w.by, q: w.q, again: query.again === '1' };
}

// Fakes deleted before the Blacklist existed: only the remark is left.
async function deletedEarlier(query, limit = 500) {
  const r = range(query);
  const params = [];
  const conds = [`r.action_type = 'Fake'`,
    'NOT EXISTS (SELECT 1 FROM customers x WHERE LOWER(x.username) = LOWER(r.username))'];
  if (r.from) { params.push(r.from); conds.push(`r.action_date >= $${params.length}::date`); }
  if (r.to) { params.push(r.to); conds.push(`r.action_date <= $${params.length}::date`); }
  const by = /^\d{1,9}$/.test(String(query.by || '')) ? Number(query.by) : 0;
  if (by) { params.push(by); conds.push(`r.caller_id = $${params.length}`); }
  const q = String(query.q || '').trim().toLowerCase();
  if (q) { params.push(`%${q}%`); conds.push(`LOWER(r.username) LIKE $${params.length}`); }
  return db.rows(
    `SELECT r.username, r.action_date::text AS date, r.note, u.name AS marked_by
       FROM remark_events r LEFT JOIN users u ON u.id = r.caller_id
      WHERE ${conds.join(' AND ')}
      ORDER BY r.action_date DESC, r.id DESC LIMIT ${limit}`,
    params
  );
}

/* ------------------------------ wrong numbers ------------------------------ */

const WRONG = `c.blacklisted_at IS NULL
  AND EXISTS (SELECT 1 FROM latest_followup lf
               JOIN followups f ON f.id = lf.followup_id
              WHERE lf.uname = LOWER(c.username) AND lf.action_type = 'Wrong Number'
                AND (c.mobile_fixed_at IS NULL OR f.created_at > c.mobile_fixed_at))`;

async function wrongNumbers(query, { all = false } = {}) {
  const params = [];
  const conds = [WRONG];
  const q = String(query.q || '').trim().toLowerCase();
  if (q) { params.push(`%${q}%`); conds.push(`(LOWER(c.username) LIKE $${params.length} OR c.mobile LIKE $${params.length})`); }
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const count = Number(await db.value(`SELECT COUNT(*)::int FROM customers c WHERE ${conds.join(' AND ')}`, params));
  const pages = all ? 1 : Math.max(1, Math.ceil(count / perOf({ query })));
  const safe = Math.min(page, pages);
  const rows = await db.rows(
    `SELECT c.id, c.username, c.mobile, c.status, c.vip_category, c.deposit_count, c.deposit_amount,
            c.last_deposit::text AS last_deposit, u.name AS caller_name,
            lf.action_date::text AS marked_on, f.response AS note, mu.name AS marked_by
       FROM customers c
       JOIN latest_followup lf ON lf.uname = LOWER(c.username)
       JOIN followups f ON f.id = lf.followup_id
       LEFT JOIN users u ON u.id = c.assigned_to
       LEFT JOIN users mu ON mu.id = COALESCE(f.caller_id, f.created_by)
      WHERE ${conds.join(' AND ')}
      ORDER BY lf.action_date DESC, c.username
      ${all ? '' : `LIMIT ${perOf({ query })} OFFSET ${(safe - 1) * perOf({ query })}`}`,
    params
  );
  return { rows, count, page: safe, pages, q };
}

/** Digits only; a leading 91/0 of a longer number is dropped. Null when it is not a mobile number. */
function cleanMobile(raw) {
  let m = String(raw || '').replace(/\D/g, '');
  if (m.length === 12 && m.startsWith('91')) m = m.slice(2);
  if (m.length === 11 && m.startsWith('0')) m = m.slice(1);
  return m.length === 10 ? m : null;
}

async function fixMobile(id, mobile) {
  const prev = await db.row('SELECT id, username, mobile FROM customers WHERE id = $1', [Number(id) || 0]);
  if (!prev) return null;
  await db.query('UPDATE customers SET mobile = $2, mobile_fixed_at = NOW() WHERE id = $1', [prev.id, mobile]);
  return prev;
}

/* ------------------------------ Excel ------------------------------ */

function sheet(wb, name, columns, rows, lifetime = false) {
  // Lifetime deposit amounts are the Super Admin's: others get the file without them.
  columns = columns.filter((c) => !c.lifetime || lifetime);
  const ws = wb.addWorksheet(name);
  ws.columns = columns;
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6D5EFC' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const r of rows) ws.addRow(r);
  columns.forEach((c, i) => { if (c.text) ws.getColumn(i + 1).numFmt = '@'; });
  return ws;
}

async function blacklistWorkbook(query, { lifetime = false } = {}) {
  const { rows } = await list(query, { all: true });
  const old = await deletedEarlier(query, 100000);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'DP7';
  sheet(wb, 'Blacklisted', [
    { header: 'Username', key: 'username', width: 24 },
    { header: 'Mobile', key: 'mobile', width: 16, text: true },
    { header: 'Blacklisted on', key: 'on', width: 18 },
    { header: 'Marked by', key: 'by', width: 18 },
    { header: 'Previous caller', key: 'prev', width: 18 },
    { header: 'Note', key: 'note', width: 40 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Deposits', key: 'dep', width: 10 },
    { header: 'Deposit amount', key: 'amt', width: 14, lifetime: true },
    { header: 'Last deposit', key: 'last', width: 14 },
    { header: 'Deposited after blacklist', key: 'again', width: 12 },
  ], rows.map((r) => ({
    username: r.username, mobile: r.mobile, on: r.blacklisted_on, by: r.marked_by || '', prev: r.prev_caller || '',
    note: r.note, status: r.status, dep: r.deposit_count, amt: Number(r.deposit_amount || 0),
    last: r.last_deposit || '', again: r.deposited_after ? 'Yes' : '',
  })), lifetime);
  sheet(wb, 'Deleted earlier', [
    { header: 'Username', key: 'username', width: 24 },
    { header: 'Marked Fake on', key: 'date', width: 16 },
    { header: 'Marked by', key: 'by', width: 18 },
    { header: 'Note', key: 'note', width: 40 },
  ], old.map((r) => ({ username: r.username, date: r.date, by: r.marked_by || '', note: r.note || '' })));
  return wb;
}

async function wrongNumbersWorkbook(query, { lifetime = false } = {}) {
  const { rows } = await wrongNumbers(query, { all: true });
  const wb = new ExcelJS.Workbook();
  wb.creator = 'DP7';
  sheet(wb, 'Wrong numbers', [
    { header: 'Username', key: 'username', width: 24 },
    { header: 'Mobile', key: 'mobile', width: 16, text: true },
    { header: 'Marked on', key: 'on', width: 14 },
    { header: 'Marked by', key: 'by', width: 18 },
    { header: 'Caller', key: 'caller', width: 18 },
    { header: 'Note', key: 'note', width: 40 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Deposits', key: 'dep', width: 10 },
    { header: 'Deposit amount', key: 'amt', width: 14, lifetime: true },
    { header: 'Last deposit', key: 'last', width: 14 },
  ], rows.map((r) => ({
    username: r.username, mobile: r.mobile, on: r.marked_on, by: r.marked_by || '', caller: r.caller_name || '',
    note: r.note || '', status: r.status, dep: r.deposit_count, amt: Number(r.deposit_amount || 0), last: r.last_deposit || '',
  })), lifetime);
  return wb;
}

async function send(res, wb, filename) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}

module.exports = {
  mark, restore, stats, list, deletedEarlier, range, wrongNumbers, cleanMobile, fixMobile,
  blacklistWorkbook, wrongNumbersWorkbook, send, sheet,
};
