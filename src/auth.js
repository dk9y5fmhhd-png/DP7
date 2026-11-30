'use strict';

const crypto = require('crypto');
const db = require('./db');
const respond = require('./lib/respond');

const PAGES = [
  { key: 'dashboard', label: 'Dashboard', url: '/', icon: 'grid', group: 'main' },
  { key: 'customers', label: 'Customers', url: '/customers', icon: 'team', group: 'main' },
  { key: 'newclients', label: 'New Clients', url: '/new-clients', icon: 'day', group: 'main' },
  { key: 'vip_customers', label: 'VIP Customer', url: '/vip/vip', icon: 'award', group: 'vip', vipTier: true },
  { key: 'premium_vip', label: 'Premium VIP', url: '/vip/premium', icon: 'award', group: 'vip', vipTier: true },
  { key: 'high_value', label: 'High Value', url: '/vip/high-value', icon: 'award', group: 'vip', vipTier: true },
  { key: 'priority', label: 'Calling List', url: '/calling', icon: 'alert', group: 'main' },
  { key: 'mycalls', label: 'My Calls', url: '/calling/my', icon: 'phone', group: 'main' },
  { key: 'calls', label: 'Call Log', url: '/calls', icon: 'clock', group: 'main' },
  { key: 'due', label: 'Follow-ups Due', url: '/calling/due', icon: 'alert', group: 'main' },
  { key: 'whatsapp', label: 'WhatsApp', url: '/whatsapp', icon: 'whatsapp', group: 'main' },
  { key: 'upload', label: 'Daily Upload', url: '/upload', icon: 'upload', group: 'main' },
  { key: 'adddata', label: 'Add Data', url: '/add-data', icon: 'plus', group: 'main' },
  { key: 'reports', label: 'Client Reports', url: '/reports', icon: 'list', group: 'reports' },
  { key: 'level_report', label: 'Level Report', url: '/reports/level', icon: 'award', group: 'reports' },
  { key: 'daily_report', label: 'Deposit Daily', url: '/reports/daily', icon: 'day', group: 'reports' },
  { key: 'weekly_report', label: 'Weekly Report', url: '/reports/weekly', icon: 'week', group: 'reports' },
  { key: 'biweekly_report', label: 'By Weekly Report', url: '/reports/biweekly', icon: 'weeks', group: 'reports' },
  { key: 'monthly_report', label: 'Monthly Report', url: '/reports/monthly', icon: 'month', group: 'reports' },
  { key: 'followups', label: 'Remarks Report', url: '/followups', icon: 'list', group: 'admin', superOnly: true },
  { key: 'cadence', label: 'Cadence', url: '/cadence', icon: 'refresh', group: 'admin', superOnly: true },
  { key: 'daily', label: 'Caller Daily', url: '/daily', icon: 'day', group: 'admin', superOnly: true },
  { key: 'assign', label: 'Assignment', url: '/assign', icon: 'check', group: 'admin', superOnly: true },
  { key: 'callers', label: 'Caller Load', url: '/callers', icon: 'layers', group: 'admin', superOnly: true },
  { key: 'approvals', label: 'Login Approvals', url: '/approvals', icon: 'shield', group: 'admin', superOnly: true },
  { key: 'backup', label: 'Backup', url: '/backup', icon: 'download', group: 'admin', superOnly: true },
  { key: 'users', label: 'Users', url: '/users', icon: 'team', group: 'admin', superOnly: true },
  { key: 'settings', label: 'Settings', url: '/settings', icon: 'settings', group: 'admin', superOnly: true },
  { key: 'hr_report', label: 'Staff Activity', url: '/hr', icon: 'users', group: 'hr', hrOnly: true },
  { key: 'wa_numbers', label: 'WhatsApp numbers', url: '/whatsapp/numbers', icon: 'whatsapp', group: 'hr', hrOnly: true },
  { key: 'wa_history', label: 'WhatsApp history', url: '/whatsapp/history', icon: 'list', group: 'hr', hrOnly: true },
  { key: 'security', label: 'Security', url: '/security', icon: 'shield', group: 'account' },
];

// Fallback names for the built-in roles; the real names come from the roles
// table (Settings → Roles & permissions) and are put on every page.
const ROLE_LABEL = { admin: 'Staff', super_admin: 'Super Admin', hr: 'HR' };

// Addresses that belong to one permission. Checked for every role except the
// Super Admin before any route runs, so a route that forgets its own check
// still cannot leak data. Routes shared by several pages (customers, calling,
// calls, follow-ups, WhatsApp chats) check permissions themselves.
const ROUTE_RULES = [
  [/^\/hr(\/|$)/i, ['hr_report']],
  [/^\/approvals(\/|$)/i, ['approvals']],
  [/^\/whatsapp\/numbers(\/|$)/i, ['wa_numbers']],
  [/^\/whatsapp\/templates(\/|$)/i, ['whatsapp.templates']],
  [/^\/whatsapp\/opt-outs(\/|$)/i, ['whatsapp.optouts']],
  [/^\/users(\/|$)/i, ['users']],
  [/^\/settings(\/|$)/i, ['settings']],
  [/^\/backup(\/|$)/i, ['backup']],
  [/^\/assign(\/|$)/i, ['assign']],
  [/^\/callers(\/|$)/i, ['callers']],
  [/^\/cadence(\/|$)/i, ['cadence']],
  [/^\/daily(\/|$)/i, ['daily']],
  [/^\/upload(\/|$)/i, ['upload']],
  [/^\/add-data(\/|$)/i, ['adddata']],
  [/^\/new-clients(\/|$)/i, ['newclients']],
  [/^\/vip(\/|$)/i, ['vip_customers', 'premium_vip', 'high_value']],
  [/^\/reports(\/|$)/i, ['reports', 'level_report', 'daily_report', 'weekly_report', 'biweekly_report', 'monthly_report']],
];

const ROLES = ['admin', 'super_admin', 'hr']; // built-in; custom roles live in the table

const PAGE_KEYS = PAGES.map((p) => p.key);

// Login ke baad user ko uske pehle allowed page par bhejo — warna dashboard
// access na hone par seedha 403 milta hai.
function landingPage(user) {
  if (!user) return '/login';
  if (can(user, 'dashboard')) return '/';
  // A role built around Staff Activity (HR) starts there.
  if (can(user, 'hr_report') && !can(user, 'customers')) return '/hr';
  const first = PAGES.find((p) => p.key !== 'dashboard' && can(user, p.key));
  return first ? first.url : '/security';
}

// One question for every page and action: does this person hold the
// permission? Their permissions are worked out on each request in
// refreshUser (role + ticked pages; see lib/rbac.js).
function can(user, key) {
  if (!user) return false;
  if (key === 'security') return true; // everyone manages their own password / 2FA
  const perms = user.perms || [];
  return perms.includes('*') || perms.includes(key);
}

const isSuper = (user) => Boolean(user && (user.perms || []).includes('*'));
// Sees every customer, not only the ones assigned to them.
const seesAll = (user) => can(user, 'customers.all');

// Session kitna lamba chalega — default 10 ghante (env se badal sakte hain)
function sessionMs() {
  const h = Number(process.env.SESSION_HOURS || 10);
  const hours = Number.isFinite(h) && h > 0 ? h : 10;
  return hours * 60 * 60 * 1000;
}

// 10 ghante ka fixed clock — har refresh par nahi badhta
function sessionExpired(req) {
  if (!req.session || !req.session.user) return false;
  const exp = Number(req.session.expiresAt || 0);
  if (!exp) return false;
  return Date.now() > exp;
}

function destroySession(req) {
  return new Promise((resolve) => {
    if (!req.session) return resolve();
    req.session.destroy(() => resolve());
  });
}

// A person's permissions: role + ticked pages, and the WhatsApp inbox when
// they are on a number's "Who may send" list (Click-to-WhatsApp).
async function loadPerms(user) {
  const perms = await require('./lib/rbac').permissionsFor({ id: user.id, role: user.role, page_access: user.page_access || [] });
  const sender = user.wa_sender !== undefined ? user.wa_sender : await db.value(
    `SELECT EXISTS (SELECT 1 FROM whatsapp_session_users su
                      JOIN whatsapp_sessions s ON s.id = su.session_id AND s.deleted_at IS NULL
                     WHERE su.user_id = $1)`, [user.id]).catch(() => false);
  if (sender) perms.add('whatsapp');
  return [...perms];
}

// Role and page access are read from the database on every request, so a
// change on the Users page (or a deleted account) applies at once instead of
// at the next login.
async function refreshUser(req, res, next) {
  const u = req.session && req.session.user;
  if (!u) return next();
  try {
    const row = await db.row(
      `SELECT u.role, u.page_access, u.name, u.login_id, u.access_changed_at,
              EXISTS (SELECT 1 FROM whatsapp_session_users su
                        JOIN whatsapp_sessions s ON s.id = su.session_id AND s.deleted_at IS NULL
                       WHERE su.user_id = u.id) AS wa_sender
         FROM users u WHERE u.id = $1`, [u.id]);
    if (!row) {
      await destroySession(req);
      return res.redirect('/login');
    }
    // Access changed after this session began: sign in again with the new access.
    const began = Number(req.session.loginAt || 0);
    if (row.access_changed_at && (!began || new Date(row.access_changed_at).getTime() > began)) {
      await destroySession(req);
      return res.redirect('/login?changed=1');
    }
    u.role = row.role;
    u.page_access = row.page_access || [];
    u.name = row.name;
    u.wa_sender = Boolean(row.wa_sender);
    u.perms = await loadPerms(u);
    u.approver = can(u, 'approvals');
  } catch (err) {
    return next(err);
  }
  next();
}

function attachUser(req, res, next) {
  // Muddat khatam → turant logout (refresh par bhi yahi hoga)
  if (sessionExpired(req)) {
    return destroySession(req).then(() => {
      res.locals.user = null;
      res.locals.can = () => false;
      res.locals.PAGES = PAGES;
      res.locals.page = null;
      res.locals.path = req.path;
      res.locals.sessionExpiredFlash = true;
      return res.redirect('/login?expired=1');
    });
  }
  res.locals.user = req.session.user || null;
  res.locals.can = (page) => can(req.session.user, page);
  res.locals.PAGES = PAGES;
  res.locals.page = null;
  res.locals.path = req.path;
  next();
}

function requireLogin(req, res, next) {
  if (sessionExpired(req)) return destroySession(req).then(() => res.redirect('/login?expired=1'));
  if (!req.session.user) {
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  next();
}

// requirePerm is the same check for actions as for pages.
function requirePage(page) {
  return function (req, res, next) {
    if (sessionExpired(req)) return destroySession(req).then(() => res.redirect('/login?expired=1'));
    if (!req.session.user) {
      req.session.returnTo = req.originalUrl;
      return res.redirect('/login');
    }
    if (!can(req.session.user, page)) {
      return respond.fail(req, res, 403, {
        title: 'Access denied',
        heading: 'Access denied',
        message: `Your account has no access to the "${page}" page. Ask the Super Admin.`,
      });
    }
    next();
  };
}

const requirePerm = (key) => requirePage(key);

// Only the Super Admin role (permission '*'): roles, and changing Super Admins.
function requireSuperAdmin(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  if (!isSuper(req.session.user)) {
    return respond.fail(req, res, 403, {
      title: 'Access denied',
      heading: 'Super Admin only',
      message: 'This page is only for the Super Admin.',
    });
  }
  next();
}

// Default deny by address, for every role except the Super Admin.
function fence(req, res, next) {
  const u = req.session && req.session.user;
  if (!u || isSuper(u)) return next();
  const rule = ROUTE_RULES.find(([re]) => re.test(req.path));
  if (!rule || rule[1].some((k) => can(u, k))) return next();
  return respond.fail(req, res, 403, {
    title: 'Access denied',
    heading: 'Access denied',
    message: 'Your role has no access to this page. Ask the Super Admin.',
  });
}
const hrFence = fence; // old name

/* ------------------------------ login approvals ------------------------------ */

// Who approves logins: anyone whose role has "Approve logins" — always the
// Super Admin, so logins can never be stuck with nobody able to approve.
async function isApprover(user) {
  return can(user, 'approvals');
}

async function approvalTtlMinutes() {
  const n = Number(await require('./settings').get('approval_ttl_minutes', 5).catch(() => 5));
  return Number.isFinite(n) && n >= 1 && n <= 60 ? Math.round(n) : 5;
}

async function requireApprover(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  if (can(req.session.user, 'approvals')) return next();
  return respond.fail(req, res, 403, {
    title: 'Access denied',
    heading: 'Access denied',
    message: 'Only the people who approve logins can open this page.',
  });
}

function requireHr(req, res, next) {
  if (!req.session.user) {
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  if (!can(req.session.user, 'hr_report')) {
    return respond.fail(req, res, 403, {
      title: 'Access denied',
      heading: 'Access denied',
      message: 'This report is for HR and the Super Admin.',
    });
  }
  next();
}

function csrfToken(req) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  return req.session.csrf;
}

// Only these routes take file uploads; each verifies the token itself after
// multer has parsed the body. Any other multipart POST is checked like a form
// (and fails, since no body is parsed), so it cannot be used to skip CSRF.
const UPLOAD_PATHS = /^\/(upload\/(customers|deposits)|add-data|assign\/import)\/?$/i;

function isMultipart(req) {
  return String(req.get('content-type') || '').toLowerCase().startsWith('multipart/form-data');
}

// multipart body multer ke andar parse hota hai, isliye CSRF check route ke
// andar hota hai (verifyCsrf) — yahan sirf aage jaane dete hain.
function checkCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (isMultipart(req) && UPLOAD_PATHS.test(req.path)) return next();
  const sent = req.body && (req.body.csrf_token || req.get('x-csrf-token'));
  if (!req.session.csrf || sent !== req.session.csrf) {
    return respond.fail(req, res, 403, {
      title: 'Session expired',
      heading: 'Form expired',
      message: 'The page was out of date. Refresh and try again.',
    });
  }
  next();
}

// multipart route ke andar, parsing ke baad.
function verifyCsrf(req) {
  if (!req.session.csrf) return false;
  const sent = (req.body && req.body.csrf_token) || req.get('x-csrf-token');
  return sent === req.session.csrf;
}

function rejectCsrf(res) {
  const { req } = res;
  return respond.fail(req, res, 403, {
    title: 'Session expired',
    heading: 'Form expired',
    message: 'The page was out of date. Refresh and try again.',
  });
}

async function audit(req, action, detail) {
  try {
    const u = req.session.user;
    await db.query(
      'INSERT INTO audit_log (user_id, login_id, action, detail, ip) VALUES ($1,$2,$3,$4,$5)',
      [u ? u.id : null, u ? u.login_id : null, action, detail || null, clientIp(req)]
    );
  } catch (err) {
    console.error('[audit]', err.message);
  }
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket ? req.socket.remoteAddress : '';
}

module.exports = {
  PAGES,
  PAGE_KEYS,
  ROLES,
  ROLE_LABEL,
  hrFence,
  fence,
  requireHr,
  requirePerm,
  isSuper,
  seesAll,
  isApprover,
  loadPerms,
  approvalTtlMinutes,
  requireApprover,
  landingPage,
  can,
  attachUser,
  refreshUser,
  sessionMs,
  sessionExpired,
  destroySession,
  requireLogin,
  requirePage,
  requireSuperAdmin,
  csrfToken,
  checkCsrf,
  verifyCsrf,
  rejectCsrf,
  isMultipart,
  audit,
  clientIp,
};






