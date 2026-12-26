'use strict';

/* Which permission each address needs — the server-side half of
   Settings → Roles & permissions. Checked for every request before any route
   runs, and DEFAULT DENY: an address that is not listed here is refused for
   everyone but the Super Admin, so a new route cannot be left open by mistake
   (tests/rbac-matrix.js also fails if a route is missing).

   Rules about WHOSE data (own customers, VIP tiers) stay in the routes; this
   file answers "may this role do this at all". A list means any one of them. */

const auth = require('../auth');
const respond = require('./respond');

const VIP = ['vip_customers', 'premium_vip', 'high_value'];

// No sign-in needed.
const PUBLIC = [
  '/login', '/login/2fa', '/login/waiting', '/login/status', '/login/complete', '/login/cancel',
  '/logout', '/language', '/health', '/firebase-messaging-sw.js',
];
// Any signed-in person: their own account and notifications.
const SELF = [
  '/me/permissions', '/security', '/security/password', '/security/2fa/start', '/security/2fa/confirm',
  '/security/2fa/disable', '/notifications', '/notifications/unread.json', '/notifications/push-config.json',
  '/notifications/:id/open', '/notifications/read-all', '/notifications/token',
  '/notifications/devices/remove', '/notifications/test',
];

// [method, address, permission(s)] — the first match wins.
const RULES = [
  // "/" sends people without the dashboard on to their own first page.
  ['GET', '/', null],

  ['GET', '/customers', 'customers'],
  ['POST', '/customers/assign', 'customers.assign'],
  ['POST', '/customers/delete-selected', 'customers.delete'],
  ['POST', '/customers/clear', 'customers.delete_all'],
  ['POST', '/customers/sync', 'customers.sync'],
  ['POST', '/customers/:id/flags', 'customers.flag'],
  ['POST', '/customers/:id/delete', 'customers.delete'],
  ['GET', '/customers/:username', ['customers', ...VIP]],

  ['GET', '/new-clients', 'newclients'],
  ['GET', '/calling', 'priority'],
  ['GET', '/calling/my', 'mycalls'],
  ['GET', '/calling/due', 'due'],
  ['POST', '/calling/remark', 'remarks.add'],
  ['GET', '/calls', 'calls'],
  ['GET', '/performance', 'caller_report'],
  ['GET', '/finance', 'finance'],
  ['GET', '/finance/monthly', 'finance'],
  ['GET', '/finance/customer', 'finance'],
  ['GET', '/finance/customer/suggest', 'finance'],
  ['POST', '/calls/call', 'calls.dial'],

  ['GET', '/office', [...VIP, 'vip.all']],
  ['POST', '/office/assign', 'office.assign'],
  ['GET', '/vip/vip', 'vip_customers'],
  ['GET', '/vip/premium', 'premium_vip'],
  ['GET', '/vip/high-value', 'high_value'],
  ['POST', '/vip/vip/assign', 'vip_customers.assign'],
  ['POST', '/vip/premium/assign', 'premium_vip.assign'],
  ['POST', '/vip/high-value/assign', 'high_value.assign'],

  ['GET', '/transfers', 'transfers'],
  ['POST', '/transfers/target', 'transfers.target'],
  ['POST', '/transfers/customer/:id', 'customers.transfer'],

  ['GET', '/blacklist', 'blacklist'],
  ['GET', '/blacklist/export.xlsx', 'blacklist'],
  ['POST', '/blacklist/:id/restore', 'blacklist.restore'],
  ['GET', '/remark-downloads', 'remark_downloads'],
  ['GET', '/remark-downloads/file/:slug', 'remark_downloads'],
  ['GET', '/wrong-numbers', 'wrong_numbers'],
  ['GET', '/wrong-numbers/export.xlsx', 'wrong_numbers'],
  ['POST', '/wrong-numbers/:id/mobile', 'wrong_numbers.edit'],

  ['GET', '/upload', 'upload'],
  ['POST', '/upload/customers', 'upload.customers'],
  ['POST', '/upload/deposits', 'upload.deposits'],
  ['POST', '/upload/clear', 'upload.clear'],

  ['GET', '/add-data', 'adddata'],
  ['POST', '/add-data', 'adddata.save'],
  ['POST', '/add-data/delete-day', 'adddata.delete_day'],

  ['GET', '/reports', 'reports'],
  ['GET', '/reports/level', 'level_report'],
  ['GET', '/reports/daily', 'daily_report'],
  ['GET', '/reports/weekly', 'weekly_report'],
  ['GET', '/reports/biweekly', 'biweekly_report'],
  ['GET', '/reports/monthly', 'monthly_report'],

  ['GET', '/hr', 'hr_report'],
  ['GET', '/hr/staff', 'hr_staff'],
  ['GET', '/hr/telecmi', 'hr_telecmi'],
  ['POST', '/hr/telecmi/test', 'hr_telecmi'],
  ['POST', '/hr/telecmi/:id', 'hr_telecmi'],
  ['POST', '/hr/telecmi/:id/remove', 'hr_telecmi'],

  ['GET', '/whatsapp/numbers', 'wa_numbers'],
  ['POST', '/whatsapp/numbers', 'wa_numbers.add'],
  ['GET', '/whatsapp/numbers/:id/link', 'wa_numbers.link'],
  ['GET', '/whatsapp/numbers/:id/state.json', 'wa_numbers.link'],
  ['POST', '/whatsapp/numbers/:id/connect', 'wa_numbers.link'],
  ['POST', '/whatsapp/numbers/:id/logout', 'wa_numbers.link'],
  ['POST', '/whatsapp/numbers/:id/delete', 'wa_numbers.delete'],
  ['POST', '/whatsapp/history/clear', 'wa_numbers.delete'],
  ['POST', '/whatsapp/numbers/:id', 'wa_numbers.edit'],
  ['POST', '/whatsapp/numbers/:id/enabled', 'wa_numbers.edit'],
  ['GET', '/whatsapp/templates', 'whatsapp.templates'],
  ['POST', '/whatsapp/templates', 'whatsapp.templates.save'],
  ['POST', '/whatsapp/templates/import', 'whatsapp.templates.save'],
  ['POST', '/whatsapp/templates/:id/delete', 'whatsapp.templates.delete'],
  ['POST', '/whatsapp/templates/:id', 'whatsapp.templates.save'],
  ['POST', '/whatsapp/opt-outs', 'whatsapp.optouts.add'],
  ['POST', '/whatsapp/opt-outs/:id/delete', 'whatsapp.optouts.remove'],
  ['GET', '/whatsapp', 'whatsapp'],
  ['GET', '/whatsapp/history', ['whatsapp', 'wa_history']],
  ['GET', '/whatsapp/report', 'wa_history'],
  ['GET', '/whatsapp/customer/:username/dialog', 'whatsapp.send'],
  ['GET', '/whatsapp/customer/:username', ['whatsapp', 'wa_history']],
  ['POST', '/whatsapp/customer/:username', 'whatsapp.send'],
  ['GET', '/whatsapp/chat/:id', ['whatsapp', 'wa_history']],
  ['POST', '/whatsapp/chat/:id', 'whatsapp.send'],

  ['GET', '/approvals', 'approvals'],
  ['GET', '/approvals/pending.json', 'approvals'],
  ['POST', '/approvals/approve-all', 'approvals.decide'],
  ['POST', '/approvals/:id/approve', 'approvals.decide'],
  ['POST', '/approvals/:id/reject', 'approvals.decide'],
  ['POST', '/approvals/user/:id/toggle', 'approvals.exempt'],

  ['GET', '/daily', 'daily'],
  ['GET', '/followups', 'followups'],
  ['POST', '/followups', 'remarks.add'],
  ['POST', '/followups/event/:id/delete', 'followups.delete'],
  ['POST', '/followups/:id/delete', 'followups.delete'],
  ['GET', '/assign', 'assign'],
  ['POST', '/assign/manual', 'assign.manual'],
  ['POST', '/assign/all-fresh', 'assign.manual'],
  ['POST', '/assign/import', 'assign.import'],
  ['POST', '/assign/apply', 'assign.import'],
  ['POST', '/assign/cancel', 'assign.import'],
  ['GET', '/cadence', 'cadence'],
  ['POST', '/cadence/refresh', 'cadence.refresh'],
  ['GET', '/callers', 'callers'],
  ['POST', '/callers/preview', 'callers.split'],
  ['POST', '/callers/apply', 'callers.split'],
  ['POST', '/callers/cancel', 'callers.split'],
  ['POST', '/callers/:id/team', 'callers.team'],
];

// Whole sections only the Super Admin can reach (superOnly in the catalog).
const SECTIONS = [
  [/^\/users(\/|$)/i, 'users'],
  [/^\/settings(\/|$)/i, 'settings'],
  [/^\/backup(\/|$)/i, 'backup'],
  [/^\/withdrawals(\/|$)/i, 'withdrawals'],
];

// Express ignores case and a trailing slash, so the rules must too.
const toRegex = (path) => new RegExp(
  `^${path.replace(/[.]/g, '\\.').replace(/:[a-z]+/gi, '[^/]+').replace(/\/$/, '')}/?$`, 'i');
const compiled = RULES.map(([method, path, need]) => ({ method, path, re: toRegex(path), need: need && [].concat(need) }));
const publicRe = PUBLIC.map(toRegex);
const selfRe = SELF.map(toRegex);

/** What an address requires: 'public' | 'self' | { need } | null (unknown). */
function lookup(method, path) {
  const m = method === 'HEAD' ? 'GET' : method;
  if (publicRe.some((re) => re.test(path))) return 'public';
  if (selfRe.some((re) => re.test(path))) return 'self';
  const section = SECTIONS.find(([re]) => re.test(path));
  if (section) return { need: [section[1]] };
  const rule = compiled.find((r) => r.method === m && r.re.test(path));
  return rule ? { need: rule.need } : null;
}

function enforce(req, res, next) {
  const found = lookup(req.method, req.path);
  if (found === 'public') return next();
  const user = req.session && req.session.user;
  if (!user) {
    if (req.method === 'GET') req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  if (found === 'self' || auth.isSuper(user)) return next();
  if (found && (!found.need || found.need.some((k) => auth.can(user, k)))) return next();
  return respond.fail(req, res, 403, {
    title: 'Access denied',
    heading: 'Access denied',
    message: 'Your role does not allow this. Ask the Super Admin.',
  });
}

/** May this person open this address? The screens ask this before showing a link. */
function allows(user, url) {
  if (!user) return false;
  const found = lookup('GET', String(url).split(/[?#]/)[0]);
  if (found === 'public' || found === 'self' || auth.isSuper(user)) return true;
  return Boolean(found && (!found.need || found.need.some((k) => auth.can(user, k))));
}

const attr = (v) => String(v).replace(/&(?!amp;)/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// For views: canOpen(url) hides a button-like link; <a<%- linkTo(url) %>> keeps
// the text (a customer's name) but only links it when it may be opened.
function viewHelpers(req, res, next) {
  const user = () => req.session && req.session.user;
  // Lifetime / all-time deposit amounts: the Super Admin only. Everyone else
  // (callers, Office staff, HR) sees money for the current month on Finance.
  res.locals.seesLifetime = auth.isSuper(user());
  res.locals.canOpen = (url) => allows(user(), url);
  res.locals.linkTo = (url) => (allows(user(), url) ? ` href="${attr(url)}"` : '');
  next();
}

module.exports = { enforce, lookup, allows, viewHelpers, RULES, PUBLIC, SELF };
