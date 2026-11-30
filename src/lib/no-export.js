'use strict';

/* Nothing can be downloaded from the CRM by anyone, Super Admin included —
   no customer data, no templates, no settings file. The download code is
   gone; this answers the old addresses with a clear message and records who
   tried. */

const auth = require('../auth');
const respond = require('./respond');

const PATHS = [
  '/reports/export',
  '/new-clients/export',
  '/assign/export',
  '/backup/export/deposits',
  '/backup/export/clients',
  '/backup/export/followups',
  '/backup/export/settings',
  '/upload/template',
  '/add-data/template',
  '/assign/template',
];

async function refuse(req, res) {
  if (!req.session.user) return res.redirect('/login');
  await auth.audit(req, 'export_blocked', req.originalUrl.slice(0, 200)).catch(() => null);
  return respond.fail(req, res, 403, {
    title: 'Access denied',
    heading: 'Downloads are turned off',
    message: 'Nothing can be downloaded from the CRM. This applies to every role, Super Admin included.',
  });
}

module.exports = { PATHS, refuse };
