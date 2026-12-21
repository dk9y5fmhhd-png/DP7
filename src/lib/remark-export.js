'use strict';

// Excel lists of customers by their latest remark: Do Not Contact, Wrong Number, Fake Client, Not Interested.
// One row per customer whose most recent remark is the chosen one. Who may download is the
// "remark_downloads" permission (Super Admin always; anyone else when it is ticked on Users / Roles).

const ExcelJS = require('exceljs');
const db = require('../db');
const D = require('./dates');
const V = require('./vip-access');
const B = require('./blacklist');

const LISTS = [
  { slug: 'do-not-contact', key: 'Do Not Contact', label: 'Do Not Contact' },
  { slug: 'wrong-number', key: 'Wrong Number', label: 'Wrong Number' },
  { slug: 'fake-client', key: 'Fake', label: 'Fake Client' },
  { slug: 'not-interested', key: 'Not Interested', label: 'Not Interested' },
];
const bySlug = (slug) => LISTS.find((l) => l.slug === slug) || null;

const LATEST = `SELECT DISTINCT ON (LOWER(username)) LOWER(username) AS uname, username, action_type, action_date, note, caller_id
                  FROM remark_events ORDER BY LOWER(username), created_at DESC, id DESC`;

// Optional day range on the day the remark was made.
function range(query) {
  const ok = (v) => (D.isDate(String(v || '')) ? String(v) : '');
  return { from: ok(query.from), to: ok(query.to) };
}

function conds(r, viewer, params) {
  const out = [];
  if (r.from) { params.push(r.from); out.push(`l.action_date >= $${params.length}::date`); }
  if (r.to) { params.push(r.to); out.push(`l.action_date <= $${params.length}::date`); }
  out.push(V.visibleSql(viewer, 'l.username', params));
  return out.join(' AND ');
}

// How many customers are on each list (for the page).
async function counts(query, viewer) {
  const r = range(query);
  const params = [];
  const where = conds(r, viewer, params);
  const rows = await db.rows(
    `SELECT l.action_type, COUNT(*)::int AS n FROM (${LATEST}) l WHERE ${where} GROUP BY 1`, params);
  const map = new Map(rows.map((x) => [x.action_type, x.n]));
  return { range: r, counts: LISTS.map((l) => ({ ...l, n: map.get(l.key) || 0 })) };
}

async function rowsFor(list, query, viewer, limit = 0) {
  const r = range(query);
  const params = [list.key];
  const where = conds(r, viewer, params);
  return db.rows(
    `SELECT l.username, c.mobile, l.action_date::text AS marked_on, mu.name AS marked_by, l.note,
            cu.name AS caller, c.status, c.vip_category, c.deposit_count, c.deposit_amount, c.last_deposit::text AS last_deposit
       FROM (${LATEST}) l
       LEFT JOIN customers c ON LOWER(c.username) = l.uname
       LEFT JOIN users cu ON cu.id = c.assigned_to
       LEFT JOIN users mu ON mu.id = l.caller_id
      WHERE l.action_type = $1 AND ${where}
      ORDER BY l.action_date DESC, l.username${limit ? ` LIMIT ${Number(limit)}` : ''}`, params);
}

// What the page shows before anyone downloads: the first rows of the chosen list.
async function preview(list, query, viewer, limit = 100) {
  return rowsFor(list, query, viewer, limit);
}

async function workbook(list, query, viewer, { lifetime = false } = {}) {
  const rows = await rowsFor(list, query, viewer);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'DP7';
  B.sheet(wb, list.label, [
    { header: 'Username', key: 'username', width: 24 },
    { header: 'Mobile', key: 'mobile', width: 16, text: true },
    { header: 'Remark', key: 'remark', width: 18 },
    { header: 'Marked on', key: 'on', width: 14 },
    { header: 'Marked by', key: 'by', width: 18 },
    { header: 'Note', key: 'note', width: 40 },
    { header: 'Current caller', key: 'caller', width: 18 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'VIP tier', key: 'vip', width: 14 },
    { header: 'Deposits', key: 'dep', width: 10 },
    { header: 'Deposit amount', key: 'amt', width: 14, lifetime: true },
    { header: 'Last deposit', key: 'last', width: 14 },
  ], rows.map((r) => ({
    username: r.username, mobile: r.mobile || '', remark: list.label, on: r.marked_on, by: r.marked_by || '', note: r.note || '',
    caller: r.caller || '', status: r.status || '', vip: r.vip_category && r.vip_category !== 'normal' ? r.vip_category : '',
    dep: r.deposit_count == null ? '' : r.deposit_count, amt: Number(r.deposit_amount || 0), last: r.last_deposit || '',
  })), lifetime);
  return { wb, count: rows.length };
}

module.exports = { LISTS, bySlug, counts, preview, workbook, range };
