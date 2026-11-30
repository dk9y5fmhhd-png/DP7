'use strict';

/* Roles and permissions — the one place that says who may do what.

   A role is a row in the `roles` table: a name, a list of permission keys,
   and whether its people can be given customers (callers). A person's
   permissions = their role's permissions + the extra pages ticked for them
   on the Users page. The Super Admin role holds '*' and cannot be changed.

   The database has the same rule as SQL functions (schema v5.4):
     user_has_perm(user_id, key)  and  is_staff_role(role)
   so the VIP trigger, auto-assignment and caller lists agree with the
   screens. */

const db = require('../db');

// Every permission. Page keys are the same as the menu pages, so the old
// per-person page ticks keep working unchanged.
const PERMISSIONS = [
  // ---- customers and calling
  { key: 'dashboard', group: 'Customers & calling', label: 'Dashboard' },
  { key: 'customers', group: 'Customers & calling', label: 'Customers' },
  { key: 'newclients', group: 'Customers & calling', label: 'New Clients' },
  { key: 'priority', group: 'Customers & calling', label: 'Calling List' },
  { key: 'mycalls', group: 'Customers & calling', label: 'My Calls' },
  { key: 'due', group: 'Customers & calling', label: 'Follow-ups Due' },
  { key: 'calls', group: 'Customers & calling', label: 'Call Log' },
  { key: 'customers.all', group: 'Customers & calling', label: 'See and work on ALL customers (not only their own)' },
  { key: 'customers.manage', group: 'Customers & calling', label: 'Assign, flag, delete and sync customers' },
  // ---- VIP
  { key: 'vip_customers', group: 'VIP', label: 'VIP Customer (own customers)' },
  { key: 'premium_vip', group: 'VIP', label: 'Premium VIP (own customers)' },
  { key: 'high_value', group: 'VIP', label: 'High Value (own customers)' },
  { key: 'vip.all', group: 'VIP', label: 'See ALL VIP, Premium and High Value customers' },
  { key: 'vip.assign', group: 'VIP', label: 'Assign VIP customers' },
  // ---- data
  { key: 'upload', group: 'Data', label: 'Daily Upload' },
  { key: 'adddata', group: 'Data', label: 'Add Data' },
  { key: 'data.clear', group: 'Data', label: 'Clear uploaded data' },
  // ---- reports
  { key: 'reports', group: 'Reports', label: 'Client Reports' },
  { key: 'level_report', group: 'Reports', label: 'Level Report' },
  { key: 'daily_report', group: 'Reports', label: 'Deposit Daily' },
  { key: 'weekly_report', group: 'Reports', label: 'Weekly Report' },
  { key: 'biweekly_report', group: 'Reports', label: 'By Weekly Report' },
  { key: 'monthly_report', group: 'Reports', label: 'Monthly Report' },
  // ---- WhatsApp
  { key: 'whatsapp', group: 'WhatsApp', label: 'WhatsApp inbox (own customers)' },
  { key: 'wa_numbers', group: 'WhatsApp', label: 'Manage WhatsApp numbers' },
  { key: 'wa_history', group: 'WhatsApp', label: 'Read all WhatsApp chats (read only, no VIP)' },
  { key: 'whatsapp.templates', group: 'WhatsApp', label: 'Manage message templates' },
  { key: 'whatsapp.optouts', group: 'WhatsApp', label: 'Manage the do-not-contact list' },
  // ---- team
  { key: 'hr_report', group: 'Team', label: 'Staff Activity' },
  { key: 'daily', group: 'Team', label: 'Caller Daily' },
  { key: 'followups', group: 'Team', label: 'Remarks Report' },
  { key: 'cadence', group: 'Team', label: 'Cadence' },
  { key: 'assign', group: 'Team', label: 'Assignment' },
  { key: 'callers', group: 'Team', label: 'Caller Load' },
  { key: 'approvals', group: 'Team', label: 'Approve logins' },
  { key: 'approvals.exempt', group: 'Team', label: 'Let an account log in without approval' },
  // ---- administration: Super Admin only (granting them would let someone make themselves Super Admin)
  { key: 'users', group: 'Administration', label: 'Users', superOnly: true },
  { key: 'settings', group: 'Administration', label: 'Settings, roles and permissions', superOnly: true },
  { key: 'backup', group: 'Administration', label: 'Backup', superOnly: true },
];
const KEYS = PERMISSIONS.map((p) => p.key);
const GRANTABLE = PERMISSIONS.filter((p) => !p.superOnly).map((p) => p.key);
// "All pages" on the Users page has always meant the ordinary pages only.
const ALL_PAGES = ['dashboard', 'customers', 'newclients', 'priority', 'mycalls', 'due', 'calls', 'whatsapp',
  'upload', 'adddata', 'reports', 'level_report', 'daily_report', 'weekly_report', 'biweekly_report', 'monthly_report'];

/* ------------------------------ roles (cached briefly) ------------------------------ */

let cache = { at: 0, roles: null };
const CACHE_MS = 10_000;

async function roles(force) {
  if (!force && cache.roles && Date.now() - cache.at < CACHE_MS) return cache.roles;
  const rows = await db.rows(
    `SELECT r.key, r.name, r.description, r.permissions, r.takes_customers, r.built_in, r.locked,
            (SELECT COUNT(*)::int FROM users u WHERE u.role = r.key) AS users,
            (SELECT COUNT(*)::int FROM user_roles ur WHERE ur.role = r.key
                AND (ur.until IS NULL OR ur.until >= CURRENT_DATE)) AS extra_users
       FROM roles r ORDER BY r.locked DESC, r.built_in DESC, r.name`);
  cache = { at: Date.now(), roles: rows };
  return rows;
}
function invalidate() { cache = { at: 0, roles: null }; }

async function role(key) {
  return (await roles()).find((r) => r.key === key) || null;
}

/** Extra roles a person holds today (until-date not passed). */
async function extraRoles(userId, { includeExpired = false } = {}) {
  if (!userId) return [];
  return db.rows(
    `SELECT ur.role, ur.until::text AS until, r.name, r.permissions, r.locked,
            (ur.until IS NOT NULL AND ur.until < CURRENT_DATE) AS expired
       FROM user_roles ur JOIN roles r ON r.key = ur.role
      WHERE ur.user_id = $1 ${includeExpired ? '' : 'AND (ur.until IS NULL OR ur.until >= CURRENT_DATE)'}
      ORDER BY r.name`, [userId]);
}

/** The permission set for one person: main role + extra roles in date. */
async function permissionsFor(user) {
  const r = await role(user.role);
  if (!r) return new Set();
  if ((r.permissions || []).includes('*')) return new Set(['*']);
  const set = new Set((r.permissions || []).filter((k) => GRANTABLE.includes(k)));
  for (const x of await extraRoles(user.id)) {
    if (x.locked) continue; // Super Admin can only ever be a main role
    (x.permissions || []).filter((k) => GRANTABLE.includes(k)).forEach((k) => set.add(k));
  }
  for (const p of user.page_access || []) {
    if (p === 'all') ALL_PAGES.forEach((k) => set.add(k));
    else if (GRANTABLE.includes(p)) set.add(p);
  }
  return set;
}

const has = (perms, key) => Boolean(perms) && (perms.includes('*') || perms.includes(key));

/* ------------------------------ editing roles ------------------------------ */

const clean = (list) => [...new Set([].concat(list || []).map(String).filter((k) => GRANTABLE.includes(k)))];

function slug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

async function createRole({ name, description, copyFrom }) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw new Error('Give the role a name.');
  const key = slug(n);
  if (!key || ['super_admin', 'admin', 'hr', 'all'].includes(key)) throw new Error('Choose another name.');
  if (await db.value('SELECT 1 FROM roles WHERE key = $1', [key])) throw new Error(`A role called "${n}" already exists.`);
  const base = copyFrom ? await role(copyFrom) : null;
  const perms = base && !base.locked ? clean(base.permissions) : [];
  await db.query(
    `INSERT INTO roles (key, name, description, permissions, takes_customers, built_in, locked)
     VALUES ($1, $2, $3, $4, $5, FALSE, FALSE)`,
    [key, n, String(description || '').trim().slice(0, 200), perms, base ? base.takes_customers : true]);
  invalidate();
  return key;
}

async function updateRole(key, { name, description, permissions, takesCustomers }) {
  const r = await role(key);
  if (!r) throw new Error('Role not found.');
  if (r.locked) throw new Error('The Super Admin role always has every permission and cannot be changed.');
  await db.query(
    `UPDATE roles SET name = $2, description = $3, permissions = $4, takes_customers = $5, updated_at = NOW()
      WHERE key = $1`,
    [key, String(name || r.name).trim().slice(0, 60) || r.name, String(description || '').trim().slice(0, 200),
      clean(permissions), Boolean(takesCustomers)]);
  invalidate();
}

async function deleteRole(key) {
  const r = await role(key);
  if (!r) throw new Error('Role not found.');
  if (r.built_in) throw new Error('Built-in roles cannot be deleted.');
  const n = Number(await db.value('SELECT COUNT(*)::int FROM users WHERE role = $1', [key]));
  if (n) throw new Error(`${n} user(s) still have this role — give them another role first.`);
  const extra = Number(await db.value(
    `SELECT COUNT(*)::int FROM user_roles WHERE role = $1 AND (until IS NULL OR until >= CURRENT_DATE)`, [key]));
  if (extra) throw new Error(`${extra} user(s) have this as an extra role — untick it on the Users page first.`);
  await db.query('DELETE FROM roles WHERE key = $1', [key]);
  invalidate();
}

/** Replace a person's extra roles. Each: { role, until: 'YYYY-MM-DD' | null }. */
async function setExtraRoles(userId, list, byId) {
  const all = await roles();
  const u = await db.row('SELECT role FROM users WHERE id = $1', [userId]);
  if (!u) throw new Error('User not found.');
  const clean = [];
  for (const x of list || []) {
    const r = all.find((y) => y.key === x.role);
    if (!r || r.locked || r.key === u.role) continue; // never Super Admin, never the main role again
    const until = /^\d{4}-\d{2}-\d{2}$/.test(String(x.until || '')) ? x.until : null;
    if (!clean.some((c) => c.role === r.key)) clean.push({ role: r.key, until });
  }
  await db.tx(async (client) => {
    await client.query('DELETE FROM user_roles WHERE user_id = $1', [userId]);
    for (const c of clean) {
      await client.query('INSERT INTO user_roles (user_id, role, until, created_by) VALUES ($1, $2, $3, $4)',
        [userId, c.role, c.until, byId || null]);
    }
  });
  invalidate();
  return clean;
}

/* ------------------------------ forced sign-out ------------------------------ */
// When someone's access changes, their open sessions end on their next click
// and they sign in again with the new access (auth.refreshUser checks this).

async function signOut(userIds, exceptId) {
  const ids = [...new Set((userIds || []).map(Number).filter((v) => v && v !== Number(exceptId)))];
  if (!ids.length) return 0;
  // The app's clock, not the database's: it is compared with the session's
  // loginAt, and two servers' clocks can differ.
  const out = await db.query('UPDATE users SET access_changed_at = $2 WHERE id = ANY($1::int[])', [ids, new Date()]);
  return out.rowCount;
}

/** Everyone who holds a role, as main or extra role. */
async function holders(key) {
  return (await db.rows(
    `SELECT id FROM users WHERE role = $1
     UNION SELECT user_id FROM user_roles WHERE role = $1`, [key])).map((r) => r.id);
}

module.exports = {
  PERMISSIONS, KEYS, GRANTABLE, ALL_PAGES,
  roles, role, invalidate, permissionsFor, has, extraRoles,
  createRole, updateRole, deleteRole, setExtraRoles, signOut, holders,
};
