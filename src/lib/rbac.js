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

/* The catalog: MODULE → PAGE → ACTIONS, the same modules as the menu.

   A page's key means "may open it"; each action is "<page>.<action>".
   An action only counts when everything it `needs` is held too (its own page,
   and for actions that reach any customer, "see ALL customers"). `needsAny`:
   at least one of these pages. Which URL needs which key is in lib/policy.js;
   a new button needs an entry in both. */
const A = (key, label, extra = {}) => ({ key, label, ...extra });
const ALL = ['customers', 'customers.all'];
const CALL_PAGES = ['mycalls', 'priority', 'customers', 'due', 'vip_customers', 'premium_vip', 'high_value'];
const vipPage = (key, label) => ({
  key, label, actions: [A(`${key}.assign`, 'Assign to staff', { needs: ['vip.all'] })],
});

const MODULES = [
  { key: 'retention', label: 'Retention', pages: [
    // Each box on the dashboard is its own permission; the quick links on it
    // follow the access to the page they open.
    { key: 'dashboard', label: 'Dashboard', actions: [
      A('dashboard.queue', "Section: Today's calling queue", { needs: ['dashboard'] }),
      A('dashboard.vip', "Section: VIP customer counts", { needs: ['dashboard'] }),
      A('dashboard.totals', "Section: Client totals", { needs: ['dashboard'] }),
      A('dashboard.cohorts', "Section: Retention by habit group", { needs: ['dashboard'] }),
      A('dashboard.trend', "Section: Activity trend", { needs: ['dashboard'] }),
      A('dashboard.followup_types', "Section: Follow-up types", { needs: ['dashboard'] }),
      A('dashboard.top_clients', "Section: Top clients", { needs: ['dashboard'] }),
      A('dashboard.followups', "Section: Recent follow-ups", { needs: ['dashboard'] }),
    ] },
    { key: 'customers', label: 'Customers', actions: [
      A('customers.all', 'See ALL customers (not only their own)', { scope: true, needs: ['customers'] }),
      A('customers.assign', 'Assign / unassign caller', { needs: ALL }),
      A('customers.flag', 'Mark Do Not Contact', { col: 'edit', short: 'Do Not Contact', needs: ALL }),
      A('customers.sync', 'Sync from deposits', { needs: ALL }),
      A('customers.delete', 'Delete customers (one or selected)', { col: 'delete', short: 'One or selected', needs: ALL, danger: true }),
      A('customers.delete_all', 'Delete ALL customers / all data', { needs: ALL, danger: true }),
    ] },
    { key: 'newclients', label: 'New Clients', actions: [] },
    { key: 'priority', label: 'Calling List', actions: [] },
    { key: 'mycalls', label: 'My Calls', actions: [] },
    { key: 'due', label: 'Follow-ups Due', actions: [] },
    { key: 'calls', label: 'Call Log', actions: [] },
    { key: 'finance', label: 'Finance (deposits, withdrawals, net balance of own customers; HR: regular customers)', actions: [] },
    { key: 'caller_report', label: 'Performance Report (own customers by status, calls and remarks)', actions: [] },
    { key: 'calling', label: 'Calling buttons (My Calls, Calling List, customer page)', virtual: true, actions: [
      A('calls.dial', 'Call a customer', { needsAny: CALL_PAGES }),
      A('customers.transfer', 'Transfer a customer to the language caller', { needsAny: CALL_PAGES }),
      A('remarks.add', 'Save a remark', { col: 'add', short: 'Remark', needsAny: [...CALL_PAGES, 'followups'] }),
      A('remarks.fake_delete', 'Use the "Fake" remark (puts the customer on the Blacklist)', { needs: ['remarks.add'], danger: true }),
    ] },
    { key: 'whatsapp', label: 'WhatsApp inbox', actions: [
      A('whatsapp.send', 'Send messages and reply', { needs: ['whatsapp'] }),
      A('whatsapp.all', 'See and answer EVERY customer\'s chat (not only their own customers\')', { scope: true, needs: ['whatsapp'] }),
    ] },
    { key: 'whatsapp.templates', label: 'WhatsApp message templates', actions: [
      A('whatsapp.templates.save', 'Add / edit templates', { col: 'edit', short: 'Add and edit', needs: ['whatsapp.templates'] }),
      A('whatsapp.templates.delete', 'Delete templates', { col: 'delete', short: 'Template', needs: ['whatsapp.templates'], danger: true }),
    ] },
    { key: 'upload', label: 'Daily Upload', actions: [
      A('upload.customers', 'Upload new customers', { needs: ['upload'] }),
      A('upload.deposits', 'Upload deposits', { needs: ['upload'] }),
      A('upload.clear', 'Delete uploaded data', { col: 'delete', short: 'Uploaded data', needs: ['upload'], danger: true }),
    ] },
  ] },
  { key: 'vip', label: 'VIP', pages: [
    vipPage('vip_customers', 'VIP Customer'),
    vipPage('premium_vip', 'Premium VIP'),
    vipPage('high_value', 'High Value'),
    { key: 'vip_all', label: 'All VIP tiers', virtual: true, actions: [
      A('vip.all', 'See ALL VIP, Premium and High Value customers (not only their own)', { scope: true }),
      A('office.assign', 'Office Users: move customers to another user', { needs: ['vip.all'] }),
    ] },
  ] },
  { key: 'data', label: 'Data', pages: [
    { key: 'wrong_numbers', label: 'Wrong Numbers (customers marked Wrong Number, Excel)', actions: [
      A('wrong_numbers.edit', 'Correct a mobile number (pencil)', { col: 'edit', short: 'Mobile number', needs: ['wrong_numbers'] }),
    ] },
    { key: 'remark_downloads', label: 'Remark Downloads (Excel of customers by latest remark: Do Not Contact, Wrong Number, Fake, Not Interested; full mobile)', actions: [] },
    { key: 'blacklist', label: 'Blacklist (customers marked Fake, full mobile, Excel)', actions: [
      A('blacklist.restore', 'Take a customer off the Blacklist', { needs: ['blacklist'] }),
    ] },
    { key: 'adddata', label: 'Add Data', actions: [
      A('adddata.save', 'Add deposits (file or paste)', { col: 'add', short: 'Deposits', needs: ['adddata'] }),
      A('adddata.delete_day', 'Delete a whole day', { col: 'delete', short: 'Whole day', needs: ['adddata'], danger: true }),
    ] },
  ] },
  { key: 'reports', label: 'Reports', pages: [
    { key: 'reports', label: 'Client Reports', actions: [] },
    { key: 'level_report', label: 'Level Report', actions: [] },
    { key: 'daily_report', label: 'Deposit Daily', actions: [] },
    { key: 'weekly_report', label: 'Weekly Report', actions: [] },
    { key: 'biweekly_report', label: 'By Weekly Report', actions: [] },
    { key: 'monthly_report', label: 'Monthly Report', actions: [] },
  ] },
  { key: 'hr', label: 'HR', pages: [
    { key: 'hr_report', label: 'Customer Calling Report (regular customers only, no VIP)', actions: [] },
    { key: 'hr_telecmi', label: 'TeleCMI IDs (add, update or remove a caller\'s ID only)', actions: [] },
    { key: 'hr_staff', label: 'Staff Activity (office staff calls and login times)', actions: [] },
    { key: 'wa_numbers', label: 'WhatsApp numbers', actions: [
      A('wa_numbers.add', 'Add a number', { col: 'add', short: 'Number', needs: ['wa_numbers'] }),
      A('wa_numbers.edit', 'Edit a number and who may send', { col: 'edit', short: 'Number', needs: ['wa_numbers'] }),
      A('wa_numbers.link', 'Link (QR), reconnect and log out', { needs: ['wa_numbers'] }),
      A('wa_numbers.delete', 'Remove a number', { col: 'delete', short: 'Number', needs: ['wa_numbers'], danger: true }),
      A('whatsapp.optouts', 'See the do-not-contact list', { needs: ['wa_numbers'] }),
      A('whatsapp.optouts.add', 'Block a number', { col: 'add', short: 'Block', needs: ['whatsapp.optouts'] }),
      A('whatsapp.optouts.remove', 'Unblock a number', { col: 'delete', short: 'Unblock', needs: ['whatsapp.optouts'], danger: true }),
    ] },
    { key: 'wa_history', label: 'WhatsApp history (read only, no VIP)', actions: [] },
    { key: 'approvals', label: 'Login Approvals', actions: [
      A('approvals.decide', 'Allow / reject logins', { needs: ['approvals'] }),
      A('approvals.exempt', 'Let an account log in without approval', { needs: ['approvals'], danger: true }),
    ] },
  ] },
  { key: 'admin', label: 'Admin', pages: [
    { key: 'daily', label: 'Caller Daily', actions: [] },
    { key: 'transfers', label: 'Transfers (who sent which customer to the language caller)', actions: [
      A('transfers.target', 'Choose the language caller', { needs: ['transfers'] }),
    ] },
    { key: 'followups', label: 'Remarks Report', actions: [
      A('followups.delete', 'Delete remarks', { col: 'delete', short: 'Remark', needs: ['followups'], danger: true }),
    ] },
    { key: 'assign', label: 'Assignment', actions: [
      A('assign.manual', 'Assign new IDs by hand', { needs: ['assign'] }),
      A('assign.import', 'Assign from an Excel file', { needs: ['assign'] }),
    ] },
    { key: 'cadence', label: 'Cadence', actions: [
      A('cadence.refresh', 'Recalculate', { needs: ['cadence'] }),
    ] },
    { key: 'callers', label: 'Caller Load', actions: [
      A('callers.split', 'Split customers between callers', { needs: ['callers'] }),
      A('callers.team', 'Change a caller\'s team', { needs: ['callers'] }),
    ] },
    // Super Admin only: granting these would let someone make themselves Super Admin.
    { key: 'users', label: 'Users', superOnly: true, actions: [] },
    { key: 'settings', label: 'Settings, roles and permissions', superOnly: true, actions: [] },
    { key: 'backup', label: 'Backup', superOnly: true, actions: [] },
    { key: 'withdrawals', label: 'Withdrawal Upload', superOnly: true, actions: [] },
  ] },
];

/* Rows of the Roles screen: one per page, with View / Add / Edit / Delete
   columns; actions that are none of those go under "Other actions". The
   do-not-contact list gets a row of its own although it opens from the
   WhatsApp numbers page. */
const OWN_ROW = { 'whatsapp.optouts': 'Do-not-contact list' };

function rows(module) {
  return module.pages.flatMap((page) => {
    const row = (label, view, actions) => ({
      label, view, superOnly: Boolean(page.superOnly),
      add: actions.filter((a) => a.col === 'add'),
      edit: actions.filter((a) => a.col === 'edit'),
      delete: actions.filter((a) => a.col === 'delete'),
      other: actions.filter((a) => !a.col),
    });
    const separate = page.actions.filter((a) => Object.keys(OWN_ROW).some((k) => a.key === k || a.key.startsWith(`${k}.`)));
    const view = page.virtual ? null : { key: page.key, label: page.label };
    return [
      row(page.label, view, page.actions.filter((a) => !separate.includes(a))),
      ...Object.entries(OWN_ROW).filter(([k]) => separate.some((a) => a.key === k)).map(([k, label]) => row(
        label, separate.find((a) => a.key === k), separate.filter((a) => a.key.startsWith(`${k}.`)))),
    ];
  });
}

// The same catalog as one flat list.
const PERMISSIONS = MODULES.flatMap((m) => m.pages.flatMap((p) => [
  ...(p.virtual ? [] : [{ key: p.key, label: p.label, module: m.key, page: p.key, superOnly: p.superOnly }]),
  ...p.actions.map((a) => ({ ...a, module: m.key, page: p.key, superOnly: p.superOnly })),
]));
const BY_KEY = new Map(PERMISSIONS.map((p) => [p.key, p]));
const KEYS = PERMISSIONS.map((p) => p.key);
const GRANTABLE = PERMISSIONS.filter((p) => !p.superOnly).map((p) => p.key);

/** Drop actions whose requirements are missing (never add anything). */
function satisfied(set) {
  const out = new Set(set);
  for (let again = true; again;) {
    again = false;
    for (const k of out) {
      const p = BY_KEY.get(k);
      if (!p) continue;
      if ((p.needs || []).some((n) => !out.has(n)) || (p.needsAny && !p.needsAny.some((n) => out.has(n)))) {
        out.delete(k);
        again = true;
      }
    }
  }
  return out;
}

// "All pages" on the Users page has always meant the ordinary pages only.
const ALL_PAGES = ['dashboard', 'customers', 'newclients', 'priority', 'mycalls', 'due', 'calls', 'caller_report', 'finance', 'whatsapp',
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
  // Across all their roles together: an action needs its page.
  return satisfied(set);
}

const has = (perms, key) => Boolean(perms) && (perms.includes('*') || perms.includes(key));

/* ------------------------------ editing roles ------------------------------ */

// What a role is saved with. A temporary role may hold only an action only if
// its requirements are in it too, so each role is complete on its own.
const clean = (list) => [...satisfied(new Set([].concat(list || []).map(String).filter((k) => GRANTABLE.includes(k))))];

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
  MODULES, rows, PERMISSIONS, KEYS, GRANTABLE, ALL_PAGES, satisfied,
  roles, role, invalidate, permissionsFor, has, extraRoles,
  createRole, updateRole, deleteRole, setExtraRoles, signOut, holders,
};
